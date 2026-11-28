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

  @min_towns 3
  @town_share 1 / 8
  @key {__MODULE__, :towns_by_word}

  @doc "The words of other towns' maps for a town (its normalized name, the atlas's first exclude key)."
  def stop_words(town) do
    {_, _, by_word} = towns_by_word()

    others =
      by_word |> Map.values() |> Enum.reduce(MapSet.new(), &MapSet.union/2) |> MapSet.delete(town)

    need = max(@min_towns, ceil(MapSet.size(others) * @town_share))

    for {word, towns} <- by_word,
        MapSet.size(MapSet.delete(towns, town)) >= need,
        do: word
  end

  @doc "Changes when the vocabulary is relearned (the town payloads carry it)."
  def version, do: elem(towns_by_word(), 1)

  # {learned at, its hash, %{word => towns that print it}}, relearned at most once per ttl
  defp towns_by_word do
    now = System.monotonic_time(:millisecond)
    ttl = Georef.config(:vocabulary_ttl_ms, 3_600_000)

    case :persistent_term.get(@key, nil) do
      {at, _, _} = v when now - at < ttl ->
        v

      _ ->
        by_word = learn()
        tap({now, :erlang.phash2(by_word), by_word}, &:persistent_term.put(@key, &1))
    end
  end

  defp learn do
    from(j in Job,
      join: a in Atlas,
      on: a.id == j.atlas_id,
      where: j.status == "done" and fragment("cardinality(?) > 0", a.exclude_keys),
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
