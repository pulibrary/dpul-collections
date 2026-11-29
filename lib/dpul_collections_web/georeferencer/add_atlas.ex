defmodule DpulCollectionsWeb.Georeferencer.AddAtlas do
  @moduledoc """
  Adding an atlas, for admins (on the LiveDashboard's Georeferencer page,
  behind its login): a manifest URL or a saved manifest file (the Library of
  Congress refuses scripts, so its manifests are saved by hand) is prepared
  first (`Queue.prepare/1`: the title's state's streets, downloaded if new, and
  the box the town is searched in), and queued once the admin has seen where.
  """
  use Phoenix.LiveComponent
  alias DpulCollections.Georef.Collab.Queue
  alias DpulCollections.Georef.Manifest

  def mount(socket) do
    {:ok,
     socket
     |> assign(
       manifest: "",
       preparing: false,
       queueing: false,
       prepared: nil,
       error: nil,
       notice: nil
     )
     |> allow_upload(:manifest_file, accept: ~w(.json), max_entries: 1, max_file_size: 20_000_000)}
  end

  def handle_event("validate", _, socket), do: {:noreply, socket}

  def handle_event("prepare", params, socket) do
    url = String.trim(params["manifest"] || "")

    files =
      consume_uploaded_entries(socket, :manifest_file, fn %{path: path}, _ ->
        {:ok, File.read!(path)}
      end)

    source =
      case files do
        [json | _] -> {:file, json}
        [] -> if url =~ ~r{\Ahttps://[^\s]+\z}, do: {:url, url}
      end

    case source do
      nil ->
        {:noreply,
         assign(socket,
           error: "Paste an IIIF manifest URL or choose a saved manifest.",
           notice: nil
         )}

      source ->
        {:noreply,
         socket
         |> assign(preparing: true, prepared: nil, manifest: url, error: nil, notice: nil)
         |> start_async(:prepare, fn -> Queue.prepare(manifest(source)) end)}
    end
  end

  def handle_event("widen", _, socket) do
    prepared = socket.assigns.prepared

    {:noreply,
     socket |> assign(preparing: true) |> start_async(:prepare, fn -> Queue.widen(prepared) end)}
  end

  def handle_event("cancel", _, socket),
    do: {:noreply, assign(socket, prepared: nil, manifest: "")}

  def handle_event("queue", _, socket) do
    prepared = socket.assigns.prepared

    {:noreply,
     socket
     |> assign(queueing: true)
     |> start_async(:queue, fn -> Queue.enqueue_prepared(prepared) end)}
  end

  defp manifest({:url, url}), do: url
  defp manifest({:file, json}), do: json |> Jason.decode!() |> Manifest.parse()

  def handle_async(:prepare, {:ok, prepared}, socket),
    do: {:noreply, assign(socket, preparing: false, prepared: prepared)}

  def handle_async(:prepare, {:exit, reason}, socket),
    do:
      {:noreply,
       assign(socket, preparing: false, error: "Couldn't read that manifest: #{why(reason)}")}

  def handle_async(:queue, {:ok, atlas}, socket) do
    {:noreply,
     assign(socket,
       queueing: false,
       manifest: "",
       prepared: nil,
       notice: "Queued #{atlas.label}: #{sheets(length(atlas.canvases))}."
     )}
  end

  def handle_async(:queue, {:exit, reason}, socket),
    do:
      {:noreply,
       assign(socket, queueing: false, error: "Couldn't queue that manifest: #{why(reason)}")}

  defp why({%{message: m}, _stack}) when is_binary(m), do: String.slice(m, 0, 200)
  defp why(reason), do: reason |> inspect() |> String.slice(0, 200)

  def render(assigns) do
    ~H"""
    <div id={@id}>
      <div :if={@error} class="alert alert-danger">{@error}</div>
      <div :if={@notice} class="alert alert-success">{@notice}</div>
      <form
        :if={!@prepared}
        id="queue-atlas"
        phx-submit="prepare"
        phx-change="validate"
        phx-target={@myself}
      >
        <div class="form-group">
          <label for="manifest-url">IIIF manifest URL</label>
          <input
            id="manifest-url"
            name="manifest"
            value={@manifest}
            placeholder="https://…/manifest"
            class="form-control"
          />
        </div>
        <div class="form-group">
          <label>
            or a saved manifest (for sites that refuse scripts, like the Library of Congress)
          </label>
          <.live_file_input upload={@uploads.manifest_file} class="form-control-file" />
        </div>
        <button class="btn btn-primary" disabled={@preparing}>
          {if @preparing, do: "Preparing… (a new state's streets take a few minutes)", else: "Prepare"}
        </button>
      </form>

      <div :if={@prepared} id="prepared-atlas" class="row">
        <div class="col-md-6">
          <h5>{@prepared.manifest.label}</h5>
          <p>{sheets(length(@prepared.manifest.canvases))}</p>
          <p>
            Searching for <b>{@prepared.town}</b>
            in {state_name(@prepared.state)}'s OpenStreetMap streets, a box {box_size(@prepared.bbox)}.
          </p>
          <p :if={@prepared.streets > 0}>{@prepared.streets} named streets in the box.</p>
          <p :if={@prepared.streets == 0} class="text-danger">
            No named streets in the box: the town wasn't found where the title says.
          </p>
          <p class="text-muted">
            The sheets must lie inside the box. A big city's atlas can reach past it: widen it.
          </p>
          <button
            phx-click="queue"
            phx-target={@myself}
            class="btn btn-primary"
            disabled={@queueing or @preparing}
          >
            {if @queueing,
              do: "Queueing…",
              else: "Queue #{sheets(length(@prepared.manifest.canvases))}"}
          </button>
          <button
            phx-click="widen"
            phx-target={@myself}
            class="btn btn-secondary"
            disabled={@preparing}
          >
            {if @preparing, do: "Widening…", else: "Widen the box"}
          </button>
          <button phx-click="cancel" phx-target={@myself} class="btn btn-link">Cancel</button>
        </div>
        <div class="col-md-6">
          <iframe
            title="The search box"
            style="width: 100%; height: 22rem; border: 1px solid #ccc"
            src={"https://www.openstreetmap.org/export/embed.html?layer=mapnik&bbox=" <> Enum.join(Tuple.to_list(@prepared.bbox), ",")}
          ></iframe>
        </div>
      </div>
    </div>
    """
  end

  defp state_name(nil), do: "New Jersey"

  defp state_name(state),
    do:
      state
      |> String.split("-")
      |> Enum.map_join(" ", &String.capitalize/1)
      |> String.replace(" Of ", " of ")

  # "13 × 13 km"
  defp box_size({a, b, c, d}) do
    km_x = (c - a) * 111.32 * :math.cos((b + d) / 2 * :math.pi() / 180)
    km_y = (d - b) * 110.57
    "#{round(km_x)} × #{round(km_y)} km"
  end

  defp sheets(1), do: "1 sheet"
  defp sheets(n), do: "#{n} sheets"
end
