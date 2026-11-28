defmodule DpulCollections.Georef.VocabularyTest do
  use DpulCollections.DataCase
  alias DpulCollections.Repo
  alias DpulCollections.Georef.Collab.{Atlas, Job, Vocabulary}

  # one atlas per town, its one finished sheet reading these words
  defp town(name, words) do
    id = "m-vocab-#{name}"

    Repo.insert!(%Atlas{
      id: id,
      manifest: "https://example.org/#{name}",
      bbox: [0.0, 0.0, 1.0, 1.0],
      exclude_keys: [name],
      canvases: []
    })

    Repo.insert!(%Job{
      atlas_id: id,
      canvas_index: 0,
      status: "done",
      result: %{
        "tokens" => Enum.map(words, &%{"text" => &1}) ++ [%{"text" => "12"}, %{"no" => "text"}]
      }
    })
  end

  test "a word other towns' maps print is map vocabulary; the town's own words don't count" do
    town("alpha", ["SHED", "Maple St.", "BRIDGE"])
    for t <- ~w(beta gamma delta), do: town(t, ["SHED", "Shed", "BRIDGE"])
    town("epsilon", ["SHED"])

    # SHED: four other towns; BRIDGE: three; Maple: only alpha's own sheet
    assert Enum.sort(Vocabulary.stop_words("alpha")) == ["bridge", "shed"]
    # for beta, BRIDGE is read in three other towns (alpha, gamma, delta)
    assert "bridge" in Vocabulary.stop_words("beta")
    assert Enum.sort(Vocabulary.stop_words("epsilon")) == ["bridge", "shed"]
    refute "maple" in Vocabulary.stop_words("beta")
    # a word of two letters is never read as a name
    refute "12" in Vocabulary.stop_words("alpha")
  end

  test "relearned only after its time is up" do
    DpulCollections.GeorefFixtures.put_georef_config(vocabulary_ttl_ms: 60_000)
    on_exit(fn -> :persistent_term.erase({Vocabulary, :towns_by_word}) end)
    :persistent_term.erase({Vocabulary, :towns_by_word})
    # THE reads as no name at all
    town("alpha", ["SHED", "THE"])
    v = Vocabulary.version()
    town("beta", ["PIPE"])
    assert Vocabulary.version() == v
  end

  test "the version follows what was learned" do
    town("alpha", ["SHED"])
    v = Vocabulary.version()
    assert Vocabulary.version() == v
    town("beta", ["PIPE"])
    refute Vocabulary.version() == v
  end
end
