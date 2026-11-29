defmodule DpulCollectionsWeb.Georeferencer.DashboardTest do
  use DpulCollectionsWeb.ConnCase
  import Phoenix.LiveViewTest
  import ExUnit.CaptureLog
  import DpulCollections.GeorefFixtures
  alias DpulCollections.Repo
  alias DpulCollections.Georef.Collab.{Atlas, Queue}

  @page "/dev/dashboard/georeferencer"

  defp admin(conn),
    do: put_req_header(conn, "authorization", "Basic " <> Base.encode64("admin:test"))

  describe "adding atlases, on the dashboard" do
    test "only admins: the dashboard asks for its login", %{conn: conn} do
      assert get(conn, @page).status == 401
    end

    test "the page shows the queue", %{conn: conn} do
      Repo.insert!(%Atlas{
        id: "00000000-0000-0000-0000-0000000000cc",
        manifest: "https://figgy.example/manifest",
        label: "Insurance maps of Testtown",
        bbox: [-74.7, 40.3, -74.6, 40.4],
        canvases: [%{"id" => "c1"}]
      })

      {:ok, _view, html} = live(admin(conn), @page)
      assert html =~ "Insurance maps of Testtown"
      assert html =~ "sheets waiting"
    end

    test "the page is left out of the menu while the georeferencer is off" do
      old = Application.get_env(:dpul_collections, :georeferencer)
      Application.put_env(:dpul_collections, :georeferencer, enabled: false)
      on_exit(fn -> Application.put_env(:dpul_collections, :georeferencer, old) end)
      assert DpulCollectionsWeb.Georeferencer.DashboardPage.menu_link(%{}, %{}) == :skip
    end

    test "nothing to add", %{conn: conn} do
      {:ok, view, _} = live(admin(conn), @page)

      assert view |> form("#queue-atlas", manifest: "not a url") |> render_submit() =~
               "Paste an IIIF manifest URL or choose a saved manifest."
    end

    test "adding an atlas from its manifest: checked, then queued", %{conn: conn} do
      url = "https://example.org/iiif/palmyra/manifest"
      Req.Test.stub(DpulCollections.Georef, &Req.Test.json(&1, palmyra_manifest(url)))
      {:ok, view, _} = live(admin(conn), @page)

      view |> form("#queue-atlas", manifest: "  #{url} ") |> render_submit()
      html = render_async(view, 5_000)
      assert html =~ "Searching for <b>Palmyra</b>"
      assert html =~ "in New Jersey&#39;s OpenStreetMap streets"
      assert html =~ ~r/a box \d+ × \d+ km/
      assert html =~ "openstreetmap.org/export/embed.html?layer=mapnik&amp;bbox=-75."
      refute has_element?(view, "#queue-atlas")
      refute Repo.get(Atlas, Queue.atlas_id(url))

      [x0, _, x1, _] = box = bbox(view)
      view |> element("button", "Widen the box") |> render_click()
      render_async(view, 5_000)
      [w0, _, w1, _] = bbox(view)
      assert_in_delta w1 - w0, 2 * (x1 - x0), 1.0e-9
      refute bbox(view) == box

      view |> element("button", "Queue 1 sheet") |> render_click()

      assert render_async(view, 5_000) =~
               "Queued Insurance maps of Palmyra, Burlington Co., New Jersey: 1 sheet."

      assert render(view) =~ "Insurance maps of Palmyra"
      refute has_element?(view, "#prepared-atlas")
      assert %{bbox: [^w0, _, ^w1, _]} = Repo.get(Atlas, Queue.atlas_id(url))
    end

    test "a saved manifest file can be added (sites that refuse scripts)", %{conn: conn} do
      # a title naming no state is searched in the default state's streets
      m = %{
        palmyra_manifest("https://example.org/iiif/saved/manifest")
        | "label" => %{"en" => ["Insurance maps of Palmyra"]}
      }

      {:ok, view, _} = live(admin(conn), @page)

      file =
        file_input(view, "#queue-atlas", :manifest_file, [
          %{name: "manifest.json", content: Jason.encode!(m), type: "application/json"}
        ])

      render_upload(file, "manifest.json")
      view |> form("#queue-atlas") |> render_change()
      view |> form("#queue-atlas") |> render_submit()
      html = render_async(view, 5_000)
      assert html =~ "Searching for <b>Palmyra</b>"
      assert html =~ "in New Jersey&#39;s OpenStreetMap streets"

      view |> element("button", "Cancel") |> render_click()
      refute has_element?(view, "#prepared-atlas")
      assert has_element?(view, "#queue-atlas")
    end

    test "a box with no streets in it is called out", %{conn: conn} do
      # an extract with nothing in it: the title's town isn't there
      with_osm_fixtures(%{})
      url = "https://example.org/iiif/palmyra/manifest"
      Req.Test.stub(DpulCollections.Georef, &Req.Test.json(&1, palmyra_manifest(url)))
      {:ok, view, _} = live(admin(conn), @page)
      view |> form("#queue-atlas", manifest: url) |> render_submit()
      assert render_async(view, 5_000) =~ "No named streets in the box"
    end

    test "the queued message counts the sheets", %{conn: conn} do
      url = "https://example.org/iiif/palmyra/manifest"
      m = palmyra_manifest(url)
      two = %{m | "items" => m["items"] ++ [%{hd(m["items"]) | "id" => "#{url}/canvas/2"}]}
      Req.Test.stub(DpulCollections.Georef, &Req.Test.json(&1, two))
      {:ok, view, _} = live(admin(conn), @page)
      view |> form("#queue-atlas", manifest: url) |> render_submit()
      render_async(view, 5_000)
      view |> element("button", "Queue 2 sheets") |> render_click()
      assert render_async(view, 5_000) =~ "New Jersey: 2 sheets."
    end

    test "a manifest that can't be read", %{conn: conn} do
      Req.Test.stub(DpulCollections.Georef, &Plug.Conn.send_resp(&1, 500, "down"))
      {:ok, view, _} = live(admin(conn), @page)

      capture_log(fn ->
        view |> form("#queue-atlas", manifest: "https://example.org/broken") |> render_submit()

        assert render_async(view, 5_000) =~
                 "Couldn&#39;t read that manifest: manifest fetch failed"
      end)

      refute render(view) =~ "Preparing"
    end

    test "a prepared atlas that can't be queued", %{conn: conn} do
      url = "https://example.org/iiif/palmyra/manifest"
      Req.Test.stub(DpulCollections.Georef, &Req.Test.json(&1, palmyra_manifest(url)))
      {:ok, view, _} = live(admin(conn), @page)
      view |> form("#queue-atlas", manifest: url) |> render_submit()
      render_async(view, 5_000)
      # the atlas table is gone, so the insert fails
      Ecto.Adapters.SQL.query!(Repo, "ALTER TABLE georef_atlases RENAME TO georef_atlases_gone")

      capture_log(fn ->
        view |> element("button", "Queue 1 sheet") |> render_click()
        assert render_async(view, 5_000) =~ "Couldn&#39;t queue that manifest"
      end)
    end
  end

  defp bbox(view) do
    [_, b] = Regex.run(~r/bbox=([-\d.,]+)/, render(view))
    b |> String.split(",") |> Enum.map(&String.to_float/1)
  end

  # a IIIF manifest of a one-sheet Palmyra atlas (the OSM fixtures are a piece of Palmyra)
  defp palmyra_manifest(url) do
    %{
      "id" => url,
      "label" => %{"en" => ["Insurance maps of Palmyra, Burlington Co., New Jersey"]},
      "navPlace" => %{
        "type" => "FeatureCollection",
        "features" => [
          %{
            "geometry" => %{
              "type" => "Polygon",
              "coordinates" => [[[-75.034, 40.0], [-75.024, 40.0], [-75.024, 40.007]]]
            }
          }
        ]
      },
      "items" => [
        %{
          "id" => "#{url}/canvas/1",
          "label" => %{"en" => ["Sheet 1"]},
          "width" => 6000,
          "height" => 7000,
          "items" => [
            %{
              "items" => [
                %{
                  "body" => %{
                    "service" => [%{"id" => "https://iiif-cloud.princeton.edu/iiif/2/p1"}]
                  }
                }
              ]
            }
          ]
        }
      ]
    }
  end
end
