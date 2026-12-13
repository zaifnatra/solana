//! Paper account routes. Handlers move here as part of the service split.
use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sessions", post(create_session))
        .route("/api/v1/account", get(account))
}
