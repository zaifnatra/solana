use mtl_service::{AppState, metrics_router, pg, pg_audit, pg_trading, router};
use std::path::PathBuf;
use tower_http::services::{ServeDir, ServeFile};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "mtl_service=info,tower_http=info".into()),
        )
        .init();
    // Paths resolve from the process cwd. No dotenv loader runs here; native
    // callers must export values, while Compose supplies its explicit environment.
    let database = std::env::var("MTL_DATABASE").unwrap_or_else(|_| "mtl.sqlite3".into());
    let bind = std::env::var("MTL_BIND").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let web_dir = std::env::var("MTL_WEB_DIR").unwrap_or_else(|_| "../web/dist".into());
    let max_accounts = std::env::var("MTL_MAX_ACCOUNTS")
        .unwrap_or_else(|_| "10000".into())
        .parse::<u64>()?;
    if !(1..=10000).contains(&max_accounts) {
        return Err("MTL_MAX_ACCOUNTS must be between 1 and 10000".into());
    }
    let (app, metrics_app) = if let Ok(database_url) = std::env::var("MTL_DATABASE_URL") {
        let ca_file = std::env::var_os("MTL_DATABASE_CA_FILE").map(PathBuf::from);
        let pool_size = std::env::var("MTL_DATABASE_POOL_SIZE")
            .unwrap_or_else(|_| "8".into())
            .parse::<u32>()?;
        let allow_insecure_local =
            std::env::var("MTL_ALLOW_INSECURE_LOCAL_DB").is_ok_and(|value| value == "1");
        let state = tokio::task::spawn_blocking(move || -> Result<_, String> {
            let pool = pg::connect(
                &database_url,
                ca_file.as_deref(),
                pool_size,
                allow_insecure_local,
            )
            .map_err(|error| format!("PostgreSQL connection failed: {error}"))?;
            pg::verify_schema(&pool)
                .map_err(|error| format!("PostgreSQL schema check failed: {error}"))?;
            let mut connection = pool
                .get()
                .map_err(|error| format!("PostgreSQL audit connection failed: {error}"))?;
            let mut tx = connection
                .build_transaction()
                .read_only(true)
                .start()
                .map_err(|error| format!("PostgreSQL audit transaction failed: {error}"))?;
            pg_audit::check_database(&mut tx)
                .map_err(|error| format!("PostgreSQL audit check failed: {error}"))?;
            tx.commit()
                .map_err(|error| format!("PostgreSQL audit commit failed: {error}"))?;
            drop(connection);
            pg_trading::PgAppState::new(pool, max_accounts)
                .map_err(|error| format!("PostgreSQL state failed: {error:?}"))
        })
        .await??;
        tracing::info!("PostgreSQL storage verified");
        (
            pg_trading::router(state.clone()),
            pg_trading::metrics_router(state),
        )
    } else {
        let state = AppState::open(database, max_accounts)
            .map_err(|e| format!("Storage initialization failed: {e:?}"))?;
        (router(state.clone()), metrics_router(state))
    };
    // Optional private listener for Prometheus. Bind it to an address that only the
    // monitoring network can reach; the public port keeps its own `/metrics` route.
    if let Ok(metrics_bind) = std::env::var("MTL_METRICS_BIND") {
        let listener = tokio::net::TcpListener::bind(&metrics_bind).await?;
        tracing::info!(address=%metrics_bind, "metrics listener started");
        tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, metrics_app).await {
                tracing::error!(%error, "metrics listener stopped");
            }
        });
    }
    let app = app.fallback_service(
        ServeDir::new(&web_dir).not_found_service(ServeFile::new(format!("{web_dir}/index.html"))),
    );
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    tracing::info!(address=%bind, mode="paper", "MTL trading service started");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await?;
    Ok(())
}

async fn shutdown() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl-C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
    tracing::info!("draining requests before shutdown");
}
