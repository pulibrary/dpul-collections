defmodule DpulCollections.Georef.Collab.Vocabulary do
  @moduledoc """
  The words maps print in many towns: SHED, PIPE, BRIDGE, WATER, AUTO and the like.
  Read off a sheet, such a word may name a street only exactly, never by a near
  spelling: BRIDGE was matching Ridge, WATER Walter and PIPE Piper. The browser
  gets the list with its town (`Collab.osm_payload/1`, "fuzzy_stop") and skips
  the fuzzy step for these words (labels.js `matchName`).

  Learned from the volunteers' OCR: a normalized word read in at least an
  eighth of the other towns (and 3). The town's own sheets don't count, so its
  own street names aren't stopped for being printed often. Measured with the
  real matcher on 20,000 OCR words from 12 towns' placed sheets (61 towns'
  vocabulary): false street matches 238 -> 163 for one real variant lost
  (CENTRE -> center). Fewer towns stopped more (3 towns: 98) but cost real
  spellings (KEARNEY -> kearny, BURNET -> burnett).
  """
  import Ecto.Query
  alias DpulCollections.Repo
  alias DpulCollections.Georef
  alias DpulCollections.Georef.Osm
  alias DpulCollections.Georef.Collab.{Atlas, Job}

  # in ETS, not :persistent_term: relearned hourly, a large map would churn the VM's literal area
  @table __MODULE__

  @doc "Makes its table; the application starts the owner (see `DpulCollections.Application`)."
  def init_cache, do: :ets.new(@table, [:named_table, :public, :set, read_concurrency: true])

  @min_towns 3
  @town_share 1 / 8

  @doc "The words of other towns' maps for a town (its normalized name, the atlas's first exclude key)."
  def stop_words(town) do
    fresh()
    [{_, by_word}] = :ets.lookup(@table, :by_word)

    others =
      by_word |> Map.values() |> Enum.reduce(MapSet.new(), &MapSet.union/2) |> MapSet.delete(town)

    need = max(@min_towns, ceil(MapSet.size(others) * @town_share))

    for {word, towns} <- by_word,
        MapSet.size(MapSet.delete(towns, town)) >= need,
        do: word
  end

  @doc "Changes when the vocabulary is relearned (the town payloads carry it)."
  def version, do: elem(fresh(), 1)

  # {learned at, hash of what was learned}, relearned at most once per ttl; the words themselves
  # (%{word => towns that print it}) under :by_word, read only when a town's list is built
  defp fresh do
    now = System.monotonic_time(:millisecond)
    ttl = Georef.config(:vocabulary_ttl_ms, 3_600_000)

    case :ets.lookup(@table, :meta) do
      [{:meta, {at, _} = v}] when now - at < ttl ->
        v

      _ ->
        by_word = learn()
        :ets.insert(@table, {:by_word, by_word})
        tap({now, :erlang.phash2(by_word)}, &:ets.insert(@table, {:meta, &1}))
    end
  end

  defp learn do
    from(j in Job,
      join: a in Atlas,
      on: a.id == j.atlas_id,
      # any job with a result: one queued again to rerun still counts
      where: not is_nil(j.result) and fragment("cardinality(?) > 0", a.exclude_keys),
      distinct: true,
      select:
        {fragment("?[1]", a.exclude_keys),
         fragment("jsonb_array_elements(coalesce(?->'tokens', '[]'))->>'text'", j.result)}
    )
    |> Repo.all()
    |> Enum.reduce(%{}, fn {town, text}, acc ->
      # the pipeline reads names of three letters or more
      if is_binary(text) and Regex.match?(~r/\p{L}.*\p{L}.*\p{L}/u, text) do
        case Osm.normalize(text) do
          "" -> acc
          word -> Map.update(acc, word, MapSet.new([town]), &MapSet.put(&1, town))
        end
      else
        acc
      end
    end)
  end
end
