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

  # search.js scaleClusters / atlasScaleFit: an atlas's scales (its anchors' scales within 8 % of
  # their median, at least 3 to a cluster), and when a part is off the nearest one by 2..8 %
  @scale_cluster 0.08
  @scale_min 3
  @scale_same 0.02

  @doc "The anchors' scales (metres per pixel) grouped as search.js `scaleClusters` does."
  def scale_clusters(scales), do: clusters(Enum.filter(scales, &(&1 > 0)), [])

  defp clusters(rest, out) when length(rest) < @scale_min, do: Enum.reverse(out)

  defp clusters(rest, out) do
    m = median(rest)
    {mine, others} = Enum.split_with(rest, &(abs(:math.log(&1 / m)) <= @scale_cluster))

    if length(mine) < @scale_min,
      do: Enum.reverse(out),
      else: clusters(others, [median(mine) | out])
  end

  defp median(xs) do
    s = Enum.sort(xs)
    n = length(s)

    if rem(n, 2) == 1,
      do: Enum.at(s, div(n, 2)),
      else: (Enum.at(s, div(n, 2) - 1) + Enum.at(s, div(n, 2))) / 2
  end

  @doc """
  A placed part the atlas-scale refit could move: 2..8 % off the nearest of the
  atlas's scale clusters (farther, it's another printed scale). Not key maps.
  """
  def off_scale?(
        %{"status" => "ok", "transform" => %{"a" => a, "b" => b}} = p,
        [_ | _] = clusters
      ) do
    s = :math.sqrt(a * a + b * b)
    off = clusters |> Enum.map(&abs(:math.log(s / &1))) |> Enum.min()
    p["key_map"] != true and off > @scale_same and off <= @scale_cluster
  end

  def off_scale?(_, _), do: false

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
