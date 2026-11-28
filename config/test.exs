import Config

# Feature flips
config :dpul_collections, :feature_account_toolbar, true

# Configure your database
#
# The MIX_TEST_PARTITION environment variable can be used
# to provide built-in test partitioning in CI environment.
# Run `mix help test` for more information.

config :dpul_collections, DpulCollections.Repo,
  username: "postgres",
  password: "postgres",
  hostname: "localhost",
  port: System.get_env("TEST_POSTGRES_PORT") || 5434,
  database: "dpul_collections_test#{System.get_env("MIX_TEST_PARTITION")}",
  pool: Ecto.Adapters.SQL.Sandbox,
  pool_size: System.schedulers_online() * 2,
  # in ms, 30 min, allows dbg in tests
  ownership_timeout: 1_800_000,
  queue_target: 5000

# Configure your other database
config :dpul_collections, DpulCollections.FiggyRepo,
  username: "postgres",
  password: "postgres",
  hostname: System.get_env("TEST_POSTGRES_FIGGY_HOST") || "localhost",
  port: System.get_env("TEST_POSTGRES_FIGGY_PORT") || 5435,
  database: "postgres",
  stacktrace: true,
  show_sensitive_data_on_connection_error: true,
  pool_size: 10,
  # in ms, 30 min, allows dbg in tests
  ownership_timeout: 1_800_000,
  queue_target: 5000

# Playwright feature tests require the server to be running
config :dpul_collections, DpulCollectionsWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  secret_key_base: "fS76i6oeLWDlMP7AEe+nExNz3J4tHyaIZrELNhSmY3LUocagaphwGc8Ff7rAh6qS",
  server: true

# In test, don't run jobs
config :dpul_collections, Oban, testing: :manual

# In test we don't send emails.
config :dpul_collections, DpulCollections.Mailer, adapter: Swoosh.Adapters.Local

# Set basic auth
config :dpul_collections, :basic_auth_username, "admin"
config :dpul_collections, :basic_auth_password, "test"
# Enable dev routes for dashboard and mailbox
config :dpul_collections, dev_routes: true

# Disable swoosh api client as it is only required for production adapters.
config :swoosh, :api_client, false

# Print only warnings and errors during test
config :logger, level: :warning

# Initialize plugs at runtime for faster test compilation
config :phoenix, :plug_init_mode, :runtime

config :phoenix_live_view,
  # Enable helpful, but potentially expensive runtime checks
  enable_expensive_runtime_checks: true

config :dpul_collections, :solr_config, %{
  read: %{
    base_url: System.get_env("SOLR_BASE_URL") || "http://localhost:8984",
    # this is the alias; dpulc1 is the collection created in bin/setup_solr.sh
    collection: "dpulc",
    username: "solr",
    password: "SolrRocks"
  },
  write: [
    %{
      # this first write index is the read index
      cache_version: 1,
      base_url: System.get_env("SOLR_BASE_URL") || "http://localhost:8984",
      collection: "dpulc1",
      config_set: "dpul-collections",
      username: "solr",
      password: "SolrRocks"
    },
    %{
      cache_version: 2,
      base_url: System.get_env("SOLR_BASE_URL") || "http://localhost:8984",
      collection: "dpulc2",
      config_set: "dpul-collections",
      username: "solr",
      password: "SolrRocks"
    }
  ]
}

# don't run indexing children
# wrap this in a function b/c the dev implementation requires it
config :dpul_collections, :start_indexing_pipeline?, fn -> false end

# Set this poll interval really small so it triggers in test.
config :dpul_collections, :figgy_hydrator, poll_interval: 50

config :dpul_collections, :web_connections, figgy_url: "https://figgy.example.com"

# Stub http requests in CacheThumbnails Oban worker
config :dpul_collections,
  thumbnail_req_options: [
    plug: {Req.Test, DpulCollections.Workers.CacheThumbnails}
  ]

# Stub http requests in CacheMosaicImages Oban worker
config :dpul_collections,
  mosaic_image_req_options: [
    plug: {Req.Test, DpulCollections.Workers.CacheMosaicImages}
  ]

# Stub http requests in Solr for status check
config :dpul_collections,
  solr_req_options: [
    plug: {Req.Test, DpulCollections.Solr.Client},
    retry: false
  ]

# Georeferencer: outside requests stubbed; a fresh cache dir per run (sheet
# images, OSM extracts, OCR models), and a stand-in for osmium that writes
# fixtures cut from the New Jersey extract (CI has no osmium)
config :dpul_collections, :georeferencer, enabled: true

config :dpul_collections,
  georef_req_options: [
    plug: {Req.Test, DpulCollections.Georef},
    retry: false
  ]

config :dpul_collections, DpulCollections.Georef,
  cache_dir: Path.join(System.tmp_dir!(), "dpul_georef_test_#{System.os_time()}"),
  osmium: Path.expand("../test/support/georef/fake_osmium", __DIR__),
  retry_pause_ms: 0,
  # the map vocabulary is relearned on every use (tests change the jobs)
  vocabulary_ttl_ms: 0

config :phoenix_test,
  otp_app: :dpul_collections,
  endpoint: DpulCollectionsWeb.Endpoint,
  playwright: [
    browser_pool: :chromium_pool,
    browser_pools: [
      [
        id: :chromium_pool,
        headless: System.get_env("PW_HEADLESS", "true") in ~w(t true),
        browser_launch_timeout: 10_000
      ]
    ],
    js_logger: nil,
    screenshot: System.get_env("PW_SCREENSHOT", "false") in ~w(t true),
    trace: System.get_env("PW_TRACE", "false") in ~w(t true),
    timeout: :timer.seconds(4)
  ]

config :honeybadger, api_key: ""
config :dpul_collections, sql_sandbox: true

config :dpul_collections, :libanswers,
  client_id: "my_id",
  client_secret: "my_secret",
  queue_id: "my_queue"

# No traces in test.
config :opentelemetry, span_processor: :simple, traces_exporter: :none

# the review count is shared and cached for a minute in dev/prod; tests need it fresh
config :dpul_collections, :review_count_ttl_ms, 0
# per-atlas review items are cached in dev/prod; tests change rows within the same microsecond
config :dpul_collections, :review_cache, false
