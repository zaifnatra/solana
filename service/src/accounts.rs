//! Paper account authentication, session creation, and account access.
use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sessions", post(create_session))
        .route("/api/v1/account", get(account))
}

pub(crate) fn token_hash(headers: &HeaderMap) -> Result<String> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(ApiError(
            StatusCode::UNAUTHORIZED,
            "Create a paper account to continue",
        ))?;
    Ok(format!("{:x}", Sha256::digest(token.as_bytes())))
}
pub(crate) fn authenticate(db: &Connection, hash: &str) -> Result<(String, u64)> {
    db.query_row(
        "SELECT id, cash FROM accounts WHERE token_hash=?1",
        [hash],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or(ApiError(
        StatusCode::UNAUTHORIZED,
        "Paper account no longer exists",
    ))
}
async fn create_session(State(state): State<AppState>) -> Result<(StatusCode, Json<Value>)> {
    // A global admission limit bounds anonymous signup even behind a proxy.
    // Forwarded IP headers are never trusted. Ingress may add stricter per-client limits.
    {
        let mut window = state.signup_window.lock().map_err(|_| internal())?;
        if window.0.elapsed() >= Duration::from_secs(60) {
            *window = (Instant::now(), 0);
        }
        if window.1 >= 30 {
            state.metrics.record_admission(Admission::SignupWindow);
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "Account creation is busy; retry in one minute",
            ));
        }
        window.1 += 1;
    }
    let cap = state.max_accounts;
    let metrics = state.metrics.clone();
    state
        .run(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let count: u64 = tx.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))?;
            if count >= cap {
                metrics.record_admission(Admission::Capacity);
                return Err(ApiError(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Paper account capacity reached",
                ));
            }
            let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
            let hash = format!("{:x}", Sha256::digest(token.as_bytes()));
            let id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES(?1,?2,?3,?4)",
                params![id, hash, INITIAL_CASH, now()],
            )?;
            tx.execute("INSERT INTO profiles(account_id) VALUES(?1)", [&id])?;
            tx.commit()?;
            Ok((
                StatusCode::CREATED,
                Json(json!({"token":token, "cash_lamports":INITIAL_CASH, "mode":"paper"})),
            ))
        })
        .await
}

async fn account(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    state
        .run(move |db| {
            let (id, cash) = authenticate(db, &hash)?;
            portfolio::account(db, &id, cash).map(Json)
        })
        .await
}
