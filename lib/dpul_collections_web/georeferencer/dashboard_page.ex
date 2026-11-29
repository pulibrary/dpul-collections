defmodule DpulCollectionsWeb.Georeferencer.DashboardPage do
  @moduledoc """
  The georeferencer's admin page, on the LiveDashboard (`/dev/dashboard/georeferencer`,
  behind its login): add an atlas (`Georeferencer.AddAtlas`) and see the queue.
  Hidden while the georeferencer is switched off.
  """
  use Phoenix.LiveDashboard.PageBuilder, refresher?: false
  alias DpulCollections.Georef.Collab.Queue
  alias DpulCollectionsWeb.Georeferencer.{AddAtlas, Routes}

  @impl true
  def menu_link(_, _), do: if(Routes.enabled?(), do: {:ok, "Georeferencer"}, else: :skip)

  @impl true
  def mount(_params, _session, socket) do
    {:ok, assign(socket, counts: Queue.counts(), atlases: Queue.atlas_counts())}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.row>
      <:col>
        <.card_title title="Add an atlas" />
        <div class="card mb-4">
          <div class="card-body">
            <.live_component module={AddAtlas} id="add-atlas" />
          </div>
        </div>
      </:col>
    </.row>
    <.row>
      <:col>
        <.card_title title="Queue" />
        <div class="card">
          <div class="card-body">
            <p>
              {Map.get(@counts, "queued", 0)} sheets waiting · {Map.get(@counts, "claimed", 0)} being worked on · {Map.get(
                @counts,
                "done",
                0
              )} done. <a href="/georeferencer">The volunteer page</a>
            </p>
            <table class="table table-sm">
              <tbody>
                <tr :for={a <- @atlases}>
                  <td>{a.label}</td>
                  <td style="white-space: nowrap">{a.sheets_done}/{a.sheets} sheets</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </:col>
    </.row>
    """
  end
end
