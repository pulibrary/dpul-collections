defmodule DpulCollections.Georef.Collab.Queue do
  @moduledoc """
  The volunteer job queue. An atlas is queued from its IIIF manifest: the
  server fetches the manifest and works out where the town is (cheap); each
  canvas becomes a job that a volunteer's browser claims, georeferences
  (assets/js/georeferencer/pipeline.js) and completes. A claim that goes quiet
  for #{10} minutes (tab closed) is handed out again.
  """

  import Ecto.Query
  alias DpulCollections.Repo
  alias DpulCollections.Georef
  alias DpulCollections.Georef.{Geometry, Manifest, Osm}
  alias DpulCollections.Georef.Collab
  alias DpulCollections.Georef.Collab.{Atlas, Job, Neighbours, Review}

  @stale_seconds 600
  @max_attempts 3
  @topic "georef:feed"

  def topic, do: @topic
  def subscribe, do: Phoenix.PubSub.subscribe(DpulCollections.PubSub, @topic)
  defp broadcast(msg), do: Phoenix.PubSub.broadcast(DpulCollections.PubSub, @topic, msg)

  @doc "Queue every canvas of an atlas (idempotent per atlas and canvas)."
  def enqueue(source), do: source |> prepare() |> enqueue_prepared()

  @doc """
  Everything about an atlas short of queueing it, for a person to check first:
  `%{manifest, bbox, town, state, streets}`. `source` is a manifest URL or an
  already parsed manifest (e.g. one saved by hand from a site that refuses
  scripts). The title's state's OpenStreetMap extract is downloaded if it isn't
  on disk. `streets` counts the named streets in the search box: none means the
  box is in the wrong place.
  """
  def prepare(manifest_url) when is_binary(manifest_url),
    do: manifest_url |> Manifest.fetch() |> prepare()

  def prepare(%Manifest{} = manifest) do
    # a Presentation 2 canvas can be a reduced copy's size; pixels here are the full image's
    manifest = if manifest.version == 2, do: Manifest.with_image_sizes(manifest), else: manifest
    Osm.ensure_extract(manifest.label)

    look(
      %{
        manifest: manifest,
        town: Georef.place_name(manifest),
        state: Osm.state_in_title(manifest.label)
      },
      Georef.search_bbox(manifest)
    )
  end

  @doc "A prepared atlas with its search box grown by half on every side (a city bigger than the box)."
  def widen(%{bbox: {a, b, c, d}} = prepared) do
    {dx, dy} = {(c - a) / 2, (d - b) / 2}
    look(prepared, {a - dx, b - dy, c + dx, d + dy})
  end

  # the town's street extract is cut now, so the first volunteer doesn't wait on it
  defp look(prepared, bbox),
    do: Map.merge(prepared, %{bbox: bbox, streets: map_size(Osm.load(bbox).groups)})

  @doc "Queue every canvas of a prepared atlas (idempotent per atlas and canvas)."
  def enqueue_prepared(%{manifest: manifest, bbox: bbox}) do
    id = atlas_id(manifest.id)

    atlas =
      %Atlas{id: id}
      |> Atlas.changeset(%{
        manifest: manifest.id,
        label: manifest.label,
        bbox: Tuple.to_list(bbox),
        exclude_keys: [Osm.normalize(Georef.town_name(manifest))],
        canvases:
          for c <- manifest.canvases do
            %{
              "id" => c.id,
              "label" => c.label,
              "service" => c.service_id,
              "width" => c.width,
              "height" => c.height
            }
          end
      })
      |> Repo.insert!(
        on_conflict: {:replace, [:label, :bbox, :exclude_keys, :canvases, :updated_at]},
        conflict_target: :id
      )

    now = DateTime.utc_now()

    rows =
      for i <- 0..(length(atlas.canvases) - 1)//1,
          do: %{
            id: Ecto.UUID.generate(),
            atlas_id: id,
            canvas_index: i,
            status: "queued",
            attempts: 0,
            inserted_at: now,
            updated_at: now
          }

    Repo.insert_all(Job, rows,
      on_conflict: :nothing,
      conflict_target: [:atlas_id, :canvas_index, :round]
    )

    broadcast(:queue_changed)
    atlas
  end

  # Figgy manifests -> their resource id; other manifests -> a hash of the URL
  def atlas_id(manifest_id) do
    case Regex.run(~r"/concern/scanned_maps/([0-9a-f-]{36})/manifest", manifest_id) do
      [_, uuid] ->
        uuid

      _ ->
        "m-" <>
          (:crypto.hash(:md5, manifest_id) |> Base.encode16(case: :lower) |> binary_part(0, 16))
    end
  end

  def get_atlas(id), do: Repo.get(Atlas, id)

  @doc """
  Hand the oldest waiting job (or one whose claim went stale) to a worker.
  Returns the job with everything the browser needs, or nil. A later round
  takes its atlas's place in the queue (`maybe_rename_round`), so an atlas is
  finished, second pass and all, before the atlases queued after it.
  """
  def claim(worker, user) do
    stale = DateTime.add(DateTime.utc_now(), -@stale_seconds, :second)
    give_up_abandoned(stale)

    Repo.transaction(fn ->
      job =
        Repo.one(
          from j in Job,
            where:
              (j.status == "queued" or (j.status == "claimed" and j.claimed_at < ^stale)) and
                j.attempts < @max_attempts,
            order_by: [asc: j.inserted_at, asc: j.round, asc: j.canvas_index],
            limit: 1,
            lock: "FOR UPDATE SKIP LOCKED"
        )

      if job do
        job
        |> Ecto.Changeset.change(%{
          status: "claimed",
          claimed_at: DateTime.utc_now(),
          worker: worker,
          user_id: user && user.id,
          attempts: job.attempts + 1
        })
        |> Repo.update!()
      end
    end)
    |> case do
      {:ok, nil} ->
        nil

      {:ok, job} ->
        broadcast(:queue_changed)
        payload(job)
    end
  end

  defp payload(job) do
    atlas = Repo.get!(Atlas, job.atlas_id)

    %{
      id: job.id,
      atlas: %{id: atlas.id, label: atlas.label},
      canvas: Enum.at(atlas.canvases, job.canvas_index),
      canvas_index: job.canvas_index,
      # where the town is, and its map projection: the page follows the sheet on the map
      bbox: atlas.bbox,
      projection:
        atlas.bbox && DpulCollections.Georef.Geometry.projection(List.to_tuple(atlas.bbox)),
      town: Collab.osm_url(Atlas.base(atlas)),
      exclude_keys: atlas.exclude_keys,
      round: job.round,
      scan_dpi: Atlas.scan_dpi(atlas),
      renames: if(job.round > 1, do: atlas.renames || %{}, else: %{}),
      # the atlas-level round: the sheets placed beyond doubt, and every placed footprint
      neighbours: if(job.round > 1, do: Neighbours.for_atlas(atlas.id)),
      # a placed sheet back only to be refitted at the atlas's scale: its first-pass parts
      refit: if(job.round > 1, do: refit_parts(job))
    }
  end

  # the first pass's parts, when every one was placed (maybe_rename_round's refits); else nil and
  # the sheet runs in full
  defp refit_parts(job) do
    ps = earlier_parts(job)
    if ps != [] and Enum.all?(checked(ps), &(&1["status"] == "ok")), do: ps
  end

  @doc """
  Store a worker's result: the job's full result, plus a credited
  Contribution (with its IIIF annotation) for each part it placed.
  """
  def complete(job_id, worker, user, result) do
    job = get_job(job_id)

    if job && job.status == "claimed" && job.worker == worker do
      atlas = Atlas |> Repo.get!(job.atlas_id) |> Atlas.base()
      canvas = Enum.at(atlas["sheets"], job.canvas_index)
      result = with_earlier(job, result)
      parts = checked(result["parts"])

      Repo.transaction(fn ->
        job
        |> Ecto.Changeset.change(%{
          status: "done",
          result: result,
          finished_at: DateTime.utc_now(),
          user_id: user && user.id
        })
        |> Repo.update!()

        better? = job.round == 1 or fitted(parts) > fitted(earlier_parts(job))
        # a refit (refitCanvas) credits the parts it moved, when it lost none
        refit? = result["refit"] == true and fitted(parts) >= fitted(earlier_parts(job))

        for p <- parts,
            p["status"] == "ok",
            user != nil,
            better? or (refit? and p["atlas_scale"] != nil) do
          {:ok, _} =
            Collab.save_part(
              user,
              atlas,
              Map.merge(canvas, %{"mask" => p["mask"], "part" => p["part"]}),
              %{
                "verdict" => "placed",
                "method" => "auto",
                "transform" => p["transform"],
                "scores" =>
                  Map.take(p, ~w(label_hits rival_hits contrast corridor scale_m_per_px)),
                "compute" => Map.take(result, ~w(timings counts gpu))
              }
            )
        end
      end)

      broadcast({:georef_result, feed_item(atlas, canvas, parts, user)})
      maybe_rename_round(job.atlas_id)
      :ok
    else
      {:error, :not_yours}
    end
  end

  # a refit's result is the first pass's with its parts refitted: the words, border and timings of
  # the first pass stay (the consistency check reads sheet numbers off the words), its rename votes
  # don't count twice
  defp with_earlier(%Job{round: r} = job, %{"refit" => true} = result) when r > 1 do
    earlier = earlier_result(job) || %{}

    earlier
    |> Map.merge(Map.take(result, ~w(parts refit round timings gpu)))
    |> Map.put("votes", [])
  end

  defp with_earlier(_, result), do: result

  defp suggests?(job),
    do: Enum.any?((job.result || %{})["parts"] || [], &(&1["neighbour"] == true))

  defp fitted(parts), do: Enum.count(checked(parts), &(&1["status"] == "ok"))

  @doc """
  The server's own check of a browser's result: a part counts as placed only
  if its printed streets line up with the modern ones (`Review.lines_up?`), or
  it is a key map (streets drawn too small for corridors). Names alone can be
  fooled: a row of names across parallel streets fits at a wrong angle too.
  Parts failing it become "unsure", for a person to check.
  """
  def checked(parts) do
    for p <- parts || [] do
      if p["status"] == "ok" and not (p["key_map"] == true or Review.lines_up?(p)),
        do: Map.merge(p, %{"status" => "unsure", "rechecked" => true}),
        else: p
    end
  end

  defp earlier_parts(job) do
    case earlier_result(job) do
      %{"parts" => ps} -> ps
      _ -> []
    end
  end

  defp earlier_result(job) do
    Repo.one(
      from j in Job,
        where:
          j.atlas_id == ^job.atlas_id and j.canvas_index == ^job.canvas_index and
            j.round < ^job.round and j.status == "done",
        order_by: [desc: j.round],
        limit: 1,
        select: j.result
    )
  end

  @doc """
  Once every round-1 job of an atlas is finished: street renames learned from
  the fitted sheets (the browsers' `votes`, `Georef.Renames` rules). If there
  are any, or the atlas has sheets placed beyond doubt (`Neighbours`, whose
  rotation and scale the sheets beside them share), the canvases with an
  unplaced part go round again with them.
  """
  def maybe_rename_round(atlas_id) do
    jobs = Repo.all(from j in Job, where: j.atlas_id == ^atlas_id)
    round1 = Enum.filter(jobs, &(&1.round == 1))

    if round1 != [] and Enum.all?(round1, &(&1.status in ~w(done failed))) and
         not Enum.any?(jobs, &(&1.round > 1)) do
      votes =
        for j <- round1,
            j.status == "done",
            [printed, modern] <- (j.result || %{})["votes"] || [],
            do: {printed, modern}

      table = DpulCollections.Georef.Renames.table(votes)

      again =
        for j <- round1,
            j.status == "done",
            Enum.any?(checked((j.result || %{})["parts"]), &(&1["status"] != "ok")),
            do: j.canvas_index

      anchors? =
        Enum.any?(
          round1,
          &(&1.status == "done" and
              Enum.any?(checked((&1.result || %{})["parts"]), fn p -> Neighbours.anchor?(p) end))
        )

      refits = refit_canvases(round1)

      if table != %{} and again != [],
        do: Repo.get!(Atlas, atlas_id) |> Ecto.Changeset.change(renames: table) |> Repo.update!()

      again = if (table != %{} or anchors?) and again != [], do: again, else: []

      if again != [] or refits != [] do
        now = DateTime.utc_now()
        # the atlas's place in the queue: its second pass goes next, not after every other atlas
        place = round1 |> Enum.map(& &1.inserted_at) |> Enum.min(DateTime)

        Repo.insert_all(
          Job,
          for(
            i <- again ++ refits,
            do: %{
              id: Ecto.UUID.generate(),
              atlas_id: atlas_id,
              canvas_index: i,
              round: 2,
              status: "queued",
              attempts: 0,
              inserted_at: place,
              updated_at: now
            }
          ),
          on_conflict: :nothing,
          conflict_target: [:atlas_id, :canvas_index, :round]
        )

        broadcast(:queue_changed)
      end
    end

    :ok
  end

  @doc """
  The placed sheets of an atlas's finished round-1 jobs with a part 2..8 % off
  the atlas's scale (the other sheets' anchors, `Neighbours.scale_clusters/1`):
  they go round again only to be refitted at it (pipeline.js `refitCanvas`).
  Held out on New Orleans, 13 of 26 such parts moved and their streets' error
  fell by a median 1 m (of about 3).
  """
  def refit_canvases(round1) do
    # each anchor's canvas and scale (Neighbours.for_atlas sends the browser the same)
    anchors =
      for j <- round1,
          j.status == "done",
          p <- checked((j.result || %{})["parts"]),
          Neighbours.anchor?(p),
          %{"a" => a, "b" => b} = p["transform"],
          do: {j.canvas_index, :math.sqrt(a * a + b * b)}

    for j <- round1,
        j.status == "done",
        ps = checked((j.result || %{})["parts"]),
        ps != [] and Enum.all?(ps, &(&1["status"] == "ok")),
        clusters = Neighbours.scale_clusters(for({i, s} <- anchors, i != j.canvas_index, do: s)),
        Enum.any?(ps, &Neighbours.off_scale?(&1, clusters)),
        do: j.canvas_index
  end

  @doc """
  Hands a closed tab's unfinished job straight back to the queue (otherwise it
  waits out the stale timeout); the try it was on doesn't count.
  """
  def release(worker) do
    {n, _} =
      from(j in Job, where: j.worker == ^worker and j.status == "claimed")
      |> Repo.update_all(set: [status: "queued", claimed_at: nil], inc: [attempts: -1])

    if n > 0, do: broadcast(:queue_changed)
    n
  end

  # a job id sent by a browser: nil unless it names a job
  defp get_job(id) do
    case Ecto.UUID.cast(id) do
      {:ok, id} -> Repo.get(Job, id)
      :error -> nil
    end
  end

  # a job whose last try went quiet without its tab saying goodbye (a crash)
  # has had its tries: fail it, so the atlas can finish and nothing waits on it
  defp give_up_abandoned(stale) do
    {_, atlas_ids} =
      from(j in Job,
        where: j.status == "claimed" and j.claimed_at < ^stale and j.attempts >= @max_attempts,
        select: j.atlas_id
      )
      |> Repo.update_all(
        set: [status: "failed", worker: nil, error: "no result after #{@max_attempts} tries"]
      )

    atlas_ids |> Enum.uniq() |> Enum.each(&maybe_rename_round/1)
  end

  def fail(job_id, worker, error) do
    job = get_job(job_id)

    if job && job.status == "claimed" && job.worker == worker do
      status = if job.attempts >= @max_attempts, do: "failed", else: "queued"

      job
      |> Ecto.Changeset.change(%{
        status: status,
        error: String.slice(error, 0, 4000),
        worker: nil
      })
      |> Repo.update!()

      if status == "failed", do: maybe_rename_round(job.atlas_id)
      broadcast(:queue_changed)
    end

    :ok
  end

  @doc "What the map shows for a finished canvas: each part's outline in lon/lat."
  def feed_item(atlas, canvas, parts, user) do
    p = Collab.projection(atlas)

    %{
      atlas: atlas["label"],
      atlas_id: atlas["id"],
      canvas: canvas["label"],
      service: canvas["service"],
      width: canvas["width"],
      height: canvas["height"],
      contributor: user && user.id,
      parts: Enum.flat_map(parts, &outline(&1, p))
    }
  end

  defp outline(%{"transform" => %{"a" => a, "b" => b, "tx" => tx, "ty" => ty}} = part, p) do
    t = %{a: a, b: b, tx: tx, ty: ty}

    [
      %{
        status: part["status"],
        part: part["part"],
        key_map: part["key_map"] == true,
        mask: part["mask"],
        outline:
          for([u, v] <- part["mask"], do: Geometry.to_lonlat(p, Geometry.transform(t, {u, v}))),
        # canvas (0,0), (1000,0), (0,1000) on the map: the browser's image overlay is affine
        corners:
          for(
            px <- [{0, 0}, {1000, 0}, {0, 1000}],
            do: Geometry.to_lonlat(p, Geometry.transform(t, px))
          )
      }
    ]
  end

  defp outline(_, _), do: []

  @doc "The latest finished canvases, newest first, as feed items."
  def recent(limit \\ 200) do
    Repo.all(
      from j in Job,
        where: j.status == "done",
        order_by: [desc: j.finished_at],
        limit: ^limit,
        preload: [:atlas]
    )
    |> Enum.map(fn j ->
      atlas = Atlas.base(j.atlas)

      feed_item(
        atlas,
        Enum.at(atlas["sheets"], j.canvas_index),
        checked((j.result || %{})["parts"]),
        nil
      )
    end)
  end

  @doc """
  The atlas's parts in the shape of a `mix georef` report's canvases: each
  finished canvas's parts as the browser fitted them ("ok", else "failed"),
  and one "pending" entry for each canvas not done yet.
  """
  def parts(%Atlas{} = a) do
    jobs =
      Repo.all(
        # a job queued again (to rerun on newer code) shows its last result until it's redone
        from j in Job,
          where: j.atlas_id == ^a.id and (j.status == "done" or not is_nil(j.result)),
          order_by: j.round
      )
      |> Enum.group_by(& &1.canvas_index)
      |> Map.new(fn {i, js} ->
        {i,
         Enum.reduce(js, fn j, best ->
           # a later round that places no more parts still shows when it suggests a placement
           # beside a neighbour (for a person to confirm), or refitted the parts at the atlas's
           # scale (it holds the first pass's parts, moved where the refit was accepted)
           if fitted(j.result["parts"]) > fitted(best.result["parts"]) or
                (fitted(j.result["parts"]) == fitted(best.result["parts"]) and
                   (suggests?(j) or j.result["refit"] == true)),
              do: j,
              else: best
         end)}
      end)

    parts =
      a.canvases
      |> Enum.with_index()
      |> Enum.flat_map(fn {c, i} -> canvas_parts(c, jobs[i]) end)

    consistent(parts, jobs, a.canvases)
  end

  # Georef.Consistency on the browsers' fits: same-scale parts overlapping by
  # more than half on the ground are declined (unless a key map vouches for one)
  defp consistent(parts, jobs, canvases) do
    fitted =
      for {p, i} <- Enum.with_index(parts), p["status"] == "ok" do
        t = p["transform"]

        %{
          idx: i,
          status: :ok,
          canvas: %{id: p["id"]},
          part: p["part"],
          label: p["label"],
          method: :labels,
          mask: Enum.map(p["mask"], fn [x, y] -> {x, y} end),
          transform: %{a: t["a"], b: t["b"], tx: t["tx"], ty: t["ty"]},
          scale: :math.sqrt(t["a"] * t["a"] + t["b"] * t["b"])
        }
      end

    tokens_by_id =
      for {c, i} <- Enum.with_index(canvases), j = jobs[i], into: %{} do
        {c["id"],
         for t <- (j.result || %{})["tokens"] || [] do
           quad = Enum.map(t["quad"], fn [x, y] -> {x, y} end)
           {xs, ys} = Enum.unzip(quad)

           %{
             text: t["text"],
             score: t["score"],
             quad: quad,
             center: {Enum.sum(xs) / 4, Enum.sum(ys) / 4}
           }
         end}
      end

    # a skeleton sheet (the blocks' outlines only, "SKELETON" by its number: New Orleans 1895
    # binds one after each of its sheets) covers the same ground as its full sheet, rightly:
    # each kind is checked on its own
    skeleton? = fn r ->
      Enum.any?(Map.get(tokens_by_id, r.canvas.id, []), &(&1.text =~ ~r/skeleton/i))
    end

    losers =
      fitted
      |> Enum.group_by(skeleton?)
      |> Enum.flat_map(fn {_, rs} ->
        DpulCollections.Georef.Consistency.losers(rs, &Map.get(tokens_by_id, &1.id, []))
      end)
      |> MapSet.new(fn {r, _} -> r.idx end)

    for {p, i} <- Enum.with_index(parts) do
      if i in losers, do: Map.merge(p, %{"status" => "failed", "conflict" => true}), else: p
    end
  end

  defp canvas_parts(c, job) do
    base = Map.take(c, ~w(id label service width height))
    full = [[0, 0], [c["width"], 0], [c["width"], c["height"]], [0, c["height"]]]

    case job do
      %Job{result: %{"parts" => [_ | _] = ps}} ->
        for p <- checked(ps) do
          Map.merge(base, %{
            "label" =>
              if(length(ps) > 1, do: "#{c["label"]} (part #{p["part"]})", else: c["label"]),
            "part" => p["part"],
            "status" => if(p["status"] == "ok", do: "ok", else: "failed"),
            "mask" => p["mask"],
            "labels" => p["labels"] || [],
            "transform" => p["transform"],
            # what the browser concluded, for the review list
            "auto_status" => p["status"],
            "label_hits" => p["label_hits"],
            "rival_hits" => p["rival_hits"],
            "contrast" => p["contrast"],
            "corridor" => p["corridor"],
            "reason" => p["reason"],
            "key_map" => p["key_map"],
            # placed beside a neighbouring sheet, for a person to confirm (Neighbours)
            "neighbour" => p["neighbour"],
            "printed_scale_ft" => p["printed_scale_ft"],
            "scale_m_per_px" => p["scale_m_per_px"],
            # an earlier result, the sheet queued to run again: kept off the review list
            "rerun" => job.status != "done"
          })
        end

      _ ->
        [Map.merge(base, %{"part" => 1, "status" => "pending", "mask" => full, "labels" => []})]
    end
  end

  def counts do
    status_counts() |> Enum.reduce(%{}, fn {_, s, n}, acc -> Map.update(acc, s, n, &(&1 + n)) end)
  end

  # job counts by {atlas, status}; a claim gone quiet (its tab closed) counts as queued
  defp status_counts do
    stale = DateTime.add(DateTime.utc_now(), -@stale_seconds, :second)

    q =
      from j in Job,
        select: %{
          atlas: j.atlas_id,
          status:
            fragment(
              "CASE WHEN ? = 'claimed' AND ? < ? THEN 'queued' ELSE ? END",
              j.status,
              j.claimed_at,
              ^stale,
              j.status
            )
        }

    from(r in subquery(q), group_by: [r.atlas, r.status], select: {r.atlas, r.status, count()})
    |> Repo.all()
  end

  @doc "Queued atlases in queue order, with job counts by status."
  def atlas_counts do
    counts = status_counts() |> Enum.group_by(&elem(&1, 0), fn {_, s, n} -> {s, n} end)

    # sheets with a finished job (rename rounds add jobs for the same sheets)
    sheets_done =
      Repo.all(
        from j in Job,
          where: j.status == "done",
          group_by: j.atlas_id,
          select: {j.atlas_id, count(j.canvas_index, :distinct)}
      )
      |> Map.new()

    Repo.all(from a in Atlas, order_by: [asc: a.inserted_at], select: {a.id, a.label, a.canvases})
    |> Enum.map(fn {id, label, canvases} ->
      %{
        id: id,
        label: label,
        sheets: length(canvases),
        sheets_done: Map.get(sheets_done, id, 0),
        counts: Map.new(counts[id] || [])
      }
    end)
  end
end
