defmodule DpulCollections.Georef.Collab.Neighbours do
  @moduledoc """
  The atlas-level round: after round 1, the sheets placed beyond doubt (anchors)
  lend their rotation and scale to the unplaced sheets next to them. A sheet's
  rotation and scale are the atlas's, so the browser need only find where its
  street names land beside an anchor (search.js `neighbourVote`).

  Anchors: placed ("ok"), corridor contrast >= 0.3, the printed grid within 2
  degrees of the modern one, and at least 4 names on their streets. On Salem
  1895 that picked 33 sheets, all right, and their scales agreed within 4 %.
  (Contrast 0.35 and 5 names picked 21, too few to sit beside sheets 3 and 5.)
  """
  import Ecto.Query
  alias DpulCollections.Repo
  alias DpulCollections.Georef.Collab.{Job, Queue}

  @anchor_contrast 0.3
  @anchor_grid 2
  @anchor_hits 4

  def anchor?(%{"status" => "ok", "transform" => %{}} = p) do
    (p["contrast"] || 0) >= @anchor_contrast and (p["label_hits"] || 0) >= @anchor_hits and
      match?(%{"delta" => d} when abs(d) <= @anchor_grid, p["grid"])
  end

  def anchor?(_), do: false

  @doc """
  The round-1 anchors and every placed part's footprint (metres, in the town's
  projection), each with its canvas index: `%{anchors: [...], placed: [...]}`.
  """
  def for_atlas(atlas_id) do
    parts =
      for j <-
            Repo.all(
              from j in Job,
                where: j.atlas_id == ^atlas_id and j.round == 1 and j.status == "done"
            ),
          p <- Queue.checked((j.result || %{})["parts"]),
          p["status"] == "ok" and is_map(p["transform"]) and is_list(p["mask"]),
          do: {j.canvas_index, p}

    %{
      anchors:
        for {i, p} <- parts, anchor?(p) do
          %{"a" => a, "b" => b} = t = p["transform"]

          %{
            canvas: i,
            rot: :math.atan2(b, a),
            scale: :math.sqrt(a * a + b * b),
            foot: foot(t, p["mask"])
          }
        end,
      placed: for({i, p} <- parts, do: %{canvas: i, foot: foot(p["transform"], p["mask"])})
    }
  end

  defp foot(%{"a" => a, "b" => b, "tx" => tx, "ty" => ty}, mask) do
    for [u, v] <- mask, do: [round(a * u + b * v + tx), round(b * u - a * v + ty)]
  end
end
