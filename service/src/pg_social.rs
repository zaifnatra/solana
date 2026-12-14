//! PostgreSQL artist and profile routes, sharing validation and response types
//! with the SQLite implementation until the storage switch is complete.

use crate::{
    ApiError,
    artists::{self, Artist, ProfileInput, Release},
    conflict, curve, internal, now, pg,
    pg_trading::{PgAppState, amount, api_error, authenticate, snapshot},
};
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::QueryRejection},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use postgres::{GenericClient, Row};
use serde_json::{Value, json};

const ARTIST_SELECT: &str = "SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,(SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=$1),a.owner_id,a.featured_release_id FROM artists a JOIN markets m USING(symbol)";

pub(crate) fn routes() -> Router<PgAppState> {
    Router::new()
        .route("/api/v1/artists", get(list).post(register))
        .route("/api/v1/artists/{symbol}", get(detail).put(update))
        .route(
            "/api/v1/artists/{symbol}/follow",
            axum::routing::put(follow),
        )
        .route(
            "/api/v1/artists/{symbol}/releases",
            axum::routing::post(publish),
        )
        .route("/api/v1/profile", get(profile).put(save_profile))
        .route("/api/v1/feed", get(feed))
}

fn pg_error(error: postgres::Error) -> ApiError {
    api_error(pg::WriteError::Database(error))
}

type PgResult<T> = Result<T, pg::WriteError<ApiError>>;

// Keep SQLSTATE intact until the surrounding transaction can retry it.
fn artist_row(row: &Row) -> PgResult<Artist> {
    let supply = amount(row, 10)?;
    Ok(Artist {
        symbol: row.try_get(0)?,
        name: row.try_get(1)?,
        username: row.try_get(2)?,
        genre: row.try_get(3)?,
        description: row.try_get(4)?,
        bio: row.try_get(5)?,
        image_url: row.try_get(6)?,
        website_url: row.try_get(7)?,
        music_url: row.try_get(8)?,
        is_demo: row.try_get(9)?,
        supply,
        reserve_lamports: amount(row, 11)?,
        next_token_lamports: curve::buy_cost(supply, 1)
            .ok_or_else(|| pg::WriteError::Domain(internal()))?,
        follower_count: amount(row, 12)?,
        following: row.try_get(13)?,
        owner_id: row.try_get(14)?,
        featured_release_id: row.try_get(15)?,
    })
}

fn release_row(row: &Row) -> PgResult<Release> {
    Ok(Release {
        id: row.try_get(0)?,
        symbol: row.try_get(1)?,
        title: row.try_get(2)?,
        description: row.try_get(3)?,
        preview_url: row.try_get(4)?,
        created_at: amount(row, 5)?,
        artist_name: row.try_get(6)?,
    })
}

fn viewer(db: &mut impl GenericClient, hash: Option<String>) -> PgResult<Option<String>> {
    hash.map(|hash| authenticate(db, &hash).map(|(id, _)| id))
        .transpose()
}

fn artist(db: &mut impl GenericClient, symbol: &str, viewer: Option<&str>) -> PgResult<Artist> {
    let row = db
        .query_opt(
            &format!("{ARTIST_SELECT} WHERE a.symbol=$2"),
            &[&viewer, &symbol],
        )?
        .ok_or(pg::WriteError::Domain(ApiError(
            StatusCode::NOT_FOUND,
            "Artist not found",
        )))?;
    artist_row(&row)
}

fn profile_response(db: &mut impl GenericClient, id: &str) -> PgResult<Json<Value>> {
    let profile = db.query_one(
        "SELECT display_name,bio FROM profiles WHERE account_id=$1",
        &[&id],
    )?;
    let profile = ProfileInput {
        display_name: profile.try_get(0)?,
        bio: profile.try_get(1)?,
    };
    let owned = db
        .query_opt(
            &format!("{ARTIST_SELECT} WHERE a.owner_id=$2"),
            &[&Some(id), &id],
        )?
        .map(|row| artist_row(&row))
        .transpose()?;
    Ok(Json(json!({"profile":profile,"artist":owned})))
}

fn paged_artist_row(row: &Row) -> PgResult<(Artist, u64)> {
    Ok((artist_row(row)?, amount(row, 16)?))
}

async fn list(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    query: Result<Query<artists::ArtistListQuery>, QueryRejection>,
) -> crate::Result<Json<Value>> {
    let hash = artists::optional_hash(&headers)?;
    let page = artists::parse_list_params(query)?;
    let fetch_limit = page.fetch_limit()?;
    state
        .run(move |pool| {
            let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
            let id = viewer(&mut *db, hash).map_err(api_error)?;
            let rank = artists::ARTIST_SORT_RANK;
            let rows = match &page.cursor {
                None => db
                    .query(
                        &format!(
                            "WITH page AS (\
                                SELECT a.symbol, a.created_at, {rank} AS sort_rank \
                                FROM artists a \
                                ORDER BY sort_rank ASC, a.created_at DESC, a.symbol ASC \
                                LIMIT $2\
                            ) \
                            SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,\
                                (SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),\
                                EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=$1),\
                                a.owner_id,a.featured_release_id,a.created_at \
                            FROM page \
                            JOIN artists a USING(symbol) \
                            JOIN markets m USING(symbol) \
                            ORDER BY page.sort_rank ASC, page.created_at DESC, page.symbol ASC"
                        ),
                        &[&id, &fetch_limit],
                    )
                    .map_err(pg_error)?,
                Some(cursor) => {
                    let cursor_created_at =
                        i64::try_from(cursor.created_at).map_err(|_| internal())?;
                    db.query(
                        &format!(
                            "WITH page AS (\
                                SELECT a.symbol, a.created_at, {rank} AS sort_rank \
                                FROM artists a \
                                WHERE ({rank}) > $2 \
                                   OR (({rank}) = $2 AND a.created_at < $3) \
                                   OR (({rank}) = $2 AND a.created_at = $3 AND a.symbol > $4) \
                                ORDER BY sort_rank ASC, a.created_at DESC, a.symbol ASC \
                                LIMIT $5\
                            ) \
                            SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,\
                                (SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),\
                                EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=$1),\
                                a.owner_id,a.featured_release_id,a.created_at \
                            FROM page \
                            JOIN artists a USING(symbol) \
                            JOIN markets m USING(symbol) \
                            ORDER BY page.sort_rank ASC, page.created_at DESC, page.symbol ASC"
                        ),
                        &[&id, &cursor.rank, &cursor_created_at, &cursor.symbol, &fetch_limit],
                    )
                    .map_err(pg_error)?
                }
            };
            let mut items = rows
                .iter()
                .map(paged_artist_row)
                .collect::<PgResult<Vec<_>>>()
                .map_err(api_error)?;
            let has_more = page.limit.is_some_and(|limit| items.len() > limit);
            if let Some(limit) = page.limit.filter(|_| has_more) {
                items.truncate(limit);
            }
            let next_cursor = if has_more {
                items
                    .last()
                    .map(|(artist, created_at)| artists::encode_cursor(*created_at, &artist.symbol))
            } else {
                None
            };
            let artists: Vec<Artist> = items.into_iter().map(|(artist, _)| artist).collect();
            Ok(Json(json!({
                "artists": artists,
                "next_cursor": next_cursor,
                "mode": "paper"
            })))
        })
        .await
}

async fn detail(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
) -> crate::Result<Json<Value>> {
    let hash = artists::optional_hash(&headers)?;
    state.run(move |pool| {
        snapshot(&pool, |tx| {
            let id = viewer(tx, hash).map_err(api_error)?;
            let current = artist(tx, &symbol, id.as_deref()).map_err(api_error)?;
            let rows = tx.query(&format!("{} WHERE r.symbol=$1 ORDER BY r.seq DESC LIMIT 100", artists::RELEASE_SELECT), &[&symbol]).map_err(pg_error)?;
            let releases = rows.iter().map(release_row).collect::<PgResult<Vec<_>>>().map_err(api_error)?;
            let featured = current.featured_release_id.as_ref().map(|release_id| {
                let row = tx.query_one(&format!("{} WHERE r.id=$1 AND r.symbol=$2", artists::RELEASE_SELECT), &[release_id, &symbol]).map_err(pg_error)?;
                release_row(&row).map_err(api_error)
            }).transpose()?;
            Ok(Json(json!({"artist":current,"releases":releases,"featured_release":featured,"mode":"paper"})))
        })
    }).await
}

async fn profile(
    State(state): State<PgAppState>,
    headers: HeaderMap,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| {
            snapshot(&pool, |tx| {
                let (id, _) = authenticate(tx, &hash).map_err(api_error)?;
                profile_response(tx, &id).map_err(api_error)
            })
        })
        .await
}

async fn save_profile(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Json(input): Json<ProfileInput>,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    let name = artists::clean_text(&input.display_name, 80, true, false)?;
    let bio = artists::clean_text(&input.bio, 500, false, true)?;
    state
        .run(move |pool| {
            pg::serializable(&pool, |tx| {
                let (id, _) = authenticate(tx, &hash)?;
                tx.execute(
                    "UPDATE profiles SET display_name=$1,bio=$2 WHERE account_id=$3",
                    &[&name, &bio, &id],
                )?;
                profile_response(tx, &id)
            })
            .map(|(result, _)| result)
            .map_err(api_error)
        })
        .await
}

async fn register(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Json(input): Json<artists::ArtistInput>,
) -> crate::Result<(StatusCode, Json<Value>)> {
    let hash = crate::accounts::token_hash(&headers)?;
    let (input, serialized) = artists::prepare_artist_input(input)?;
    state.run(move |pool| {
        pg::serializable(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash)?;
            let existing = tx.query_opt("SELECT symbol,registration_json FROM artists WHERE owner_id=$1", &[&id])?;
            if let Some(existing) = existing {
                let symbol: String = existing.try_get(0)?;
                let original: String = existing.try_get(1)?;
                if original != serialized {
                    return Err(pg::WriteError::Domain(conflict("This account already owns an artist profile")));
                }
                let artist = artist(tx, &symbol, Some(&id))?;
                return Ok((StatusCode::OK, Json(json!({"artist":artist,"mode":"paper"}))));
            }
            let exists: bool = tx.query_one("SELECT EXISTS(SELECT 1 FROM markets WHERE symbol=$1)", &[&input.symbol])?.get(0);
            if exists {
                return Err(pg::WriteError::Domain(conflict("That symbol is already registered")));
            }
            tx.execute("INSERT INTO markets(symbol,name,genre) VALUES($1,$2,$3)", &[&input.symbol,&input.name,&input.genre])?;
            let created_at = i64::try_from(now()).map_err(|_| pg::WriteError::Domain(internal()))?;
            tx.execute("INSERT INTO artists(symbol,owner_id,username,description,bio,image_url,website_url,music_url,registration_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
                &[&input.symbol,&id,&format!("@{}",input.symbol.to_ascii_lowercase()),&input.description,&input.bio,&input.image_url,&input.website_url,&input.music_url,&serialized,&created_at])?;
            let artist = artist(tx, &input.symbol, Some(&id))?;
            Ok((StatusCode::CREATED, Json(json!({"artist":artist,"mode":"paper"}))))
        }).map(|(result, _)| result).map_err(api_error)
    }).await
}

async fn update(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<artists::ArtistUpdate>,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    let input = artists::prepare_artist_update(input)?;
    state.run(move |pool| {
        pg::serializable(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash)?;
            let current = artist(tx, &symbol, Some(&id))?;
            if current.owner_id.as_deref() != Some(&id) {
                return Err(pg::WriteError::Domain(ApiError(StatusCode::FORBIDDEN, "Only the artist owner can edit this page")));
            }
            if let Some(release_id) = &input.featured_release_id {
                let belongs: bool = tx.query_one("SELECT EXISTS(SELECT 1 FROM releases WHERE id=$1 AND symbol=$2)", &[release_id,&symbol])?.get(0);
                if !belongs {
                    return Err(pg::WriteError::Domain(crate::invalid("Choose a published release from this artist")));
                }
            }
            tx.execute("UPDATE markets SET name=$1,genre=$2 WHERE symbol=$3", &[&input.name,&input.genre,&symbol])?;
            tx.execute("UPDATE artists SET description=$1,bio=$2,image_url=$3,website_url=$4,music_url=$5,featured_release_id=$6 WHERE symbol=$7",
                &[&input.description,&input.bio,&input.image_url,&input.website_url,&input.music_url,&input.featured_release_id,&symbol])?;
            let artist = artist(tx, &symbol, Some(&id))?;
            Ok(Json(json!({"artist":artist,"mode":"paper"})))
        }).map(|(result, _)| result).map_err(api_error)
    }).await
}

async fn follow(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<artists::FollowInput>,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| {
            pg::serializable(&pool, |tx| {
                let (id, _) = authenticate(tx, &hash)?;
                let current = artist(tx, &symbol, Some(&id))?;
                if input.following && !current.following {
                    let count: i64 = tx
                        .query_one("SELECT COUNT(*) FROM follows WHERE account_id=$1", &[&id])?
                        .get(0);
                    if count >= 500 {
                        return Err(pg::WriteError::Domain(crate::invalid(
                            "You can follow up to 500 artists",
                        )));
                    }
                    let created_at =
                        i64::try_from(now()).map_err(|_| pg::WriteError::Domain(internal()))?;
                    tx.execute(
                        "INSERT INTO follows(account_id,symbol,created_at) VALUES($1,$2,$3)",
                        &[&id, &symbol, &created_at],
                    )?;
                } else if !input.following {
                    tx.execute(
                        "DELETE FROM follows WHERE account_id=$1 AND symbol=$2",
                        &[&id, &symbol],
                    )?;
                }
                let result = artist(tx, &symbol, Some(&id))?;
                Ok(Json(
                    json!({"following":result.following,"follower_count":result.follower_count}),
                ))
            })
            .map(|(result, _)| result)
            .map_err(api_error)
        })
        .await
}

async fn publish(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<artists::ReleaseInput>,
) -> crate::Result<(StatusCode, Json<Value>)> {
    let hash = crate::accounts::token_hash(&headers)?;
    let (input, key, serialized) = artists::prepare_release_input(input)?;
    state.run(move |pool| {
        pg::serializable(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash)?;
            let current = artist(tx, &symbol, Some(&id))?;
            if current.owner_id.as_deref() != Some(&id) {
                return Err(pg::WriteError::Domain(ApiError(StatusCode::FORBIDDEN, "Only the artist owner can publish releases")));
            }
            let existing = tx.query_opt("SELECT request_json FROM releases WHERE symbol=$1 AND idempotency_key=$2", &[&symbol,&key])?;
            if let Some(existing) = existing {
                let original: String = existing.try_get(0)?;
                if original != serialized {
                    return Err(pg::WriteError::Domain(conflict("Idempotency key already used for a different release")));
                }
                let row = tx.query_one(&format!("{} WHERE r.symbol=$1 AND r.idempotency_key=$2", artists::RELEASE_SELECT), &[&symbol,&key])?;
                let release = release_row(&row)?;
                return Ok((StatusCode::OK, Json(json!({"release":release}))));
            }
            let count: i64 = tx.query_one("SELECT COUNT(*) FROM releases WHERE symbol=$1", &[&symbol])?.get(0);
            if count >= 100 {
                return Err(pg::WriteError::Domain(crate::invalid("This artist has reached the 100-release limit")));
            }
            let release = Release {
                id: uuid::Uuid::new_v4().to_string(), symbol: symbol.clone(),
                title: input.title.clone(), description: input.description.clone(),
                preview_url: input.preview_url.clone(), created_at: now(), artist_name: current.name,
            };
            let created_at = i64::try_from(release.created_at).map_err(|_| pg::WriteError::Domain(internal()))?;
            tx.execute("INSERT INTO releases(id,symbol,title,description,preview_url,created_at,idempotency_key,request_json) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
                &[&release.id,&release.symbol,&release.title,&release.description,&release.preview_url,&created_at,&key,&serialized])?;
            Ok((StatusCode::CREATED, Json(json!({"release":release}))))
        }).map(|(result, _)| result).map_err(api_error)
    }).await
}

async fn feed(State(state): State<PgAppState>, headers: HeaderMap) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state.run(move |pool| {
        snapshot(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash).map_err(api_error)?;
            let rows = tx.query(&format!("{ARTIST_SELECT} WHERE EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=$2){}", artists::ARTIST_ORDER), &[&Some(id.as_str()), &id]).map_err(pg_error)?;
            let following = rows.iter().map(artist_row).collect::<PgResult<Vec<_>>>().map_err(api_error)?;
            let rows = tx.query(&format!("{} WHERE EXISTS(SELECT 1 FROM follows f WHERE f.symbol=r.symbol AND f.account_id=$1) ORDER BY r.seq DESC LIMIT 100", artists::RELEASE_SELECT), &[&id]).map_err(pg_error)?;
            let releases = rows.iter().map(release_row).collect::<PgResult<Vec<_>>>().map_err(api_error)?;
            Ok(Json(json!({"following":following,"releases":releases})))
        })
    }).await
}
