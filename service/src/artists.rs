//! Persistent creator profiles, discovery, follows, and release updates.
use super::*;
use axum::extract::{Path, Query, rejection::QueryRejection};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/artists", get(list).post(register))
        .route("/api/v1/artists/{symbol}", get(detail).put(update))
        .route(
            "/api/v1/artists/{symbol}/follow",
            axum::routing::put(follow),
        )
        .route("/api/v1/artists/{symbol}/releases", post(publish))
        .route("/api/v1/profile", get(profile).put(save_profile))
        .route("/api/v1/feed", get(feed))
}

const ARTIST_SELECT: &str = "SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,(SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=?1),a.owner_id,a.featured_release_id FROM artists a JOIN markets m USING(symbol)";
pub(crate) const ARTIST_SORT_RANK: &str = "CASE a.symbol WHEN 'KINJI' THEN 0 WHEN 'KAYTRA' THEN 1 WHEN 'LEAN' THEN 2 WHEN 'TECCA' THEN 3 WHEN 'BLUE' THEN 4 ELSE 5 END";
pub(crate) const ARTIST_ORDER: &str = " ORDER BY CASE a.symbol WHEN 'KINJI' THEN 0 WHEN 'KAYTRA' THEN 1 WHEN 'LEAN' THEN 2 WHEN 'TECCA' THEN 3 WHEN 'BLUE' THEN 4 ELSE 5 END, a.created_at DESC,a.symbol";
pub(crate) const DEFAULT_PAGE_SIZE: usize = 50;
pub(crate) const MAX_PAGE_SIZE: usize = 100;
const MAX_CURSOR_LEN: usize = 256;
const BASE64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

#[derive(Deserialize)]
pub(crate) struct ArtistListQuery {
    limit: Option<String>,
    cursor: Option<String>,
}

#[derive(Debug)]
pub(crate) struct ArtistCursor {
    pub(crate) rank: i32,
    pub(crate) created_at: u64,
    pub(crate) symbol: String,
}

pub(crate) struct ArtistListParams {
    /// `None` when the request has neither `limit` nor `cursor`: the full list, as before paging.
    pub(crate) limit: Option<usize>,
    pub(crate) cursor: Option<ArtistCursor>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CursorPayload {
    v: u8,
    created_at: u64,
    symbol: String,
}

fn valid_symbol(symbol: &str) -> bool {
    (3..=12).contains(&symbol.len())
        && symbol
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && symbol.as_bytes()[0].is_ascii_uppercase()
}

fn artist_sort_rank(symbol: &str) -> i32 {
    match symbol {
        "KINJI" => 0,
        "KAYTRA" => 1,
        "LEAN" => 2,
        "TECCA" => 3,
        "BLUE" => 4,
        _ => 5,
    }
}

fn base64url_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(BASE64URL_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(BASE64URL_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64URL_ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(BASE64URL_ALPHABET[(b2 & 0x3f) as usize] as char);
        }
    }
    out
}

fn base64url_val(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    for chunk in bytes.chunks(4) {
        let v0 = base64url_val(chunk[0])?;
        let v1 = base64url_val(chunk[1])?;
        match chunk.len() {
            4 => {
                let v2 = base64url_val(chunk[2])?;
                let v3 = base64url_val(chunk[3])?;
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
                out.push((v2 << 6) | v3);
            }
            3 => {
                let v2 = base64url_val(chunk[2])?;
                if v2 & 0x03 != 0 {
                    return None;
                }
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
            }
            2 => {
                if v1 & 0x0f != 0 {
                    return None;
                }
                out.push((v0 << 2) | (v1 >> 4));
            }
            _ => return None,
        }
    }
    Some(out)
}

fn bad_request(message: &'static str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message)
}

pub(crate) fn encode_cursor(created_at: u64, symbol: &str) -> String {
    let payload = CursorPayload {
        v: 1,
        created_at,
        symbol: symbol.to_owned(),
    };
    let json = serde_json::to_vec(&payload).expect("cursor serialization cannot fail");
    base64url_encode(&json)
}

fn decode_cursor(raw: &str) -> Result<ArtistCursor> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_LEN {
        return Err(bad_request("Invalid cursor"));
    }
    let bytes = base64url_decode(raw).ok_or_else(|| bad_request("Invalid cursor"))?;
    let payload: CursorPayload =
        serde_json::from_slice(&bytes).map_err(|_| bad_request("Invalid cursor"))?;
    if payload.v != 1
        || i64::try_from(payload.created_at).is_err()
        || !valid_symbol(&payload.symbol)
    {
        return Err(bad_request("Invalid cursor"));
    }
    Ok(ArtistCursor {
        rank: artist_sort_rank(&payload.symbol),
        created_at: payload.created_at,
        symbol: payload.symbol,
    })
}

impl ArtistListParams {
    /// Rows to fetch: one extra to detect another page, or every row when unpaged.
    pub(crate) fn fetch_limit(&self) -> Result<i64> {
        match self.limit {
            Some(limit) => i64::try_from(limit + 1).map_err(|_| internal()),
            None => Ok(i64::MAX),
        }
    }
}

pub(crate) fn parse_list_params(
    query: std::result::Result<Query<ArtistListQuery>, QueryRejection>,
) -> Result<ArtistListParams> {
    let Query(query) = query.map_err(|_| bad_request("Invalid query parameters"))?;
    let unpaged = query.limit.is_none() && query.cursor.is_none();
    let limit = match query.limit {
        None => DEFAULT_PAGE_SIZE,
        Some(raw) => {
            let parsed: u64 = raw
                .parse()
                .map_err(|_| bad_request("Limit must be a positive integer"))?;
            if parsed == 0 {
                return Err(bad_request("Limit must be a positive integer"));
            }
            usize::try_from(parsed)
                .unwrap_or(MAX_PAGE_SIZE)
                .min(MAX_PAGE_SIZE)
        }
    };
    let cursor = query.cursor.as_deref().map(decode_cursor).transpose()?;
    Ok(ArtistListParams {
        limit: (!unpaged).then_some(limit),
        cursor,
    })
}

#[derive(Serialize)]
pub(crate) struct Artist {
    pub(crate) symbol: String,
    pub(crate) name: String,
    pub(crate) username: String,
    pub(crate) genre: String,
    pub(crate) description: String,
    pub(crate) bio: String,
    pub(crate) image_url: String,
    pub(crate) website_url: String,
    pub(crate) music_url: String,
    pub(crate) is_demo: bool,
    pub(crate) supply: u64,
    pub(crate) reserve_lamports: u64,
    pub(crate) next_token_lamports: u64,
    pub(crate) follower_count: u64,
    pub(crate) following: bool,
    pub(crate) owner_id: Option<String>,
    pub(crate) featured_release_id: Option<String>,
}
fn artist_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Artist> {
    let supply = r.get(10)?;
    Ok(Artist {
        symbol: r.get(0)?,
        name: r.get(1)?,
        username: r.get(2)?,
        genre: r.get(3)?,
        description: r.get(4)?,
        bio: r.get(5)?,
        image_url: r.get(6)?,
        website_url: r.get(7)?,
        music_url: r.get(8)?,
        is_demo: r.get(9)?,
        supply,
        reserve_lamports: r.get(11)?,
        next_token_lamports: curve::buy_cost(supply, 1).unwrap(),
        follower_count: r.get(12)?,
        following: r.get(13)?,
        owner_id: r.get(14)?,
        featured_release_id: r.get(15)?,
    })
}
fn artist(db: &Connection, symbol: &str, viewer: Option<&str>) -> Result<Artist> {
    db.query_row(
        &format!("{ARTIST_SELECT} WHERE a.symbol=?2"),
        params![viewer, symbol],
        artist_row,
    )
    .optional()?
    .ok_or(ApiError(StatusCode::NOT_FOUND, "Artist not found"))
}
pub(crate) fn optional_hash(headers: &HeaderMap) -> Result<Option<String>> {
    if headers.contains_key(header::AUTHORIZATION) {
        Ok(Some(token_hash(headers)?))
    } else {
        Ok(None)
    }
}
fn viewer(db: &Connection, hash: Option<String>) -> Result<Option<String>> {
    hash.map(|hash| authenticate(db, &hash).map(|(id, _)| id))
        .transpose()
}

fn paged_artist_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(Artist, u64)> {
    Ok((artist_row(r)?, r.get(16)?))
}

pub(super) async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: std::result::Result<Query<ArtistListQuery>, QueryRejection>,
) -> Result<Json<Value>> {
    let hash = optional_hash(&headers)?;
    let page = parse_list_params(query)?;
    let fetch_limit = page.fetch_limit()?;
    state
        .run(move |db| {
            let id = viewer(db, hash)?;
            let mut items: Vec<(Artist, u64)> = match &page.cursor {
                None => {
                    let sql = format!(
                        "WITH page AS (\
                            SELECT a.symbol, a.created_at, {ARTIST_SORT_RANK} AS sort_rank \
                            FROM artists a \
                            ORDER BY sort_rank ASC, a.created_at DESC, a.symbol ASC \
                            LIMIT ?2\
                        ) \
                        SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,\
                            (SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),\
                            EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=?1),\
                            a.owner_id,a.featured_release_id,a.created_at \
                        FROM page \
                        JOIN artists a USING(symbol) \
                        JOIN markets m USING(symbol) \
                        ORDER BY page.sort_rank ASC, page.created_at DESC, page.symbol ASC"
                    );
                    let mut stmt = db.prepare(&sql)?;
                    stmt.query_map(params![id, fetch_limit], paged_artist_row)?
                        .collect::<std::result::Result<Vec<_>, _>>()?
                }
                Some(cursor) => {
                    let cursor_created_at =
                        i64::try_from(cursor.created_at).map_err(|_| internal())?;
                    let sql = format!(
                        "WITH page AS (\
                            SELECT a.symbol, a.created_at, {ARTIST_SORT_RANK} AS sort_rank \
                            FROM artists a \
                            WHERE ({ARTIST_SORT_RANK}) > ?2 \
                               OR (({ARTIST_SORT_RANK}) = ?2 AND a.created_at < ?3) \
                               OR (({ARTIST_SORT_RANK}) = ?2 AND a.created_at = ?3 AND a.symbol > ?4) \
                            ORDER BY sort_rank ASC, a.created_at DESC, a.symbol ASC \
                            LIMIT ?5\
                        ) \
                        SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,\
                            (SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),\
                            EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=?1),\
                            a.owner_id,a.featured_release_id,a.created_at \
                        FROM page \
                        JOIN artists a USING(symbol) \
                        JOIN markets m USING(symbol) \
                        ORDER BY page.sort_rank ASC, page.created_at DESC, page.symbol ASC"
                    );
                    let mut stmt = db.prepare(&sql)?;
                    stmt.query_map(
                        params![id, cursor.rank, cursor_created_at, cursor.symbol, fetch_limit],
                        paged_artist_row,
                    )?
                    .collect::<std::result::Result<Vec<_>, _>>()?
                }
            };
            let has_more = page.limit.is_some_and(|limit| items.len() > limit);
            if let Some(limit) = page.limit.filter(|_| has_more) {
                items.truncate(limit);
            }
            let next_cursor = if has_more {
                items
                    .last()
                    .map(|(artist, created_at)| encode_cursor(*created_at, &artist.symbol))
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

#[derive(Serialize)]
pub(crate) struct Release {
    pub(crate) id: String,
    pub(crate) symbol: String,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) preview_url: String,
    pub(crate) created_at: u64,
    pub(crate) artist_name: String,
}
fn release_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Release> {
    Ok(Release {
        id: r.get(0)?,
        symbol: r.get(1)?,
        title: r.get(2)?,
        description: r.get(3)?,
        preview_url: r.get(4)?,
        created_at: r.get(5)?,
        artist_name: r.get(6)?,
    })
}
pub(crate) const RELEASE_SELECT: &str = "SELECT r.id,r.symbol,r.title,r.description,r.preview_url,r.created_at,m.name FROM releases r JOIN markets m USING(symbol)";

pub(super) async fn detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
) -> Result<Json<Value>> {
    let hash = optional_hash(&headers)?;
    state
        .run(move |db| {
            let id = viewer(db, hash)?;
            let artist = artist(db, &symbol, id.as_deref())?;
            let mut stmt = db.prepare(&format!(
                "{RELEASE_SELECT} WHERE r.symbol=?1 ORDER BY r.rowid DESC LIMIT 100"
            ))?;
            let releases = stmt
                .query_map([&symbol], release_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let featured = artist.featured_release_id.as_ref().map(|id| {
                db.query_row(&format!("{RELEASE_SELECT} WHERE r.id=?1 AND r.symbol=?2"), params![id, symbol], release_row)
            }).transpose()?;
            Ok(Json(json!({"artist":artist,"releases":releases,"featured_release":featured,"mode":"paper"})))
        })
        .await
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProfileInput {
    pub(crate) display_name: String,
    #[serde(default)]
    pub(crate) bio: String,
}
pub(crate) fn clean_text(
    value: &str,
    max: usize,
    required: bool,
    multiline: bool,
) -> Result<String> {
    let value = value.trim();
    if (required && value.is_empty())
        || value.chars().count() > max
        || value
            .chars()
            .any(|c| c.is_control() && !(multiline && c == '\n'))
    {
        return Err(invalid(
            "Text is missing, too long, or contains unsupported control characters",
        ));
    }
    Ok(value.to_owned())
}
fn profile_response(db: &Connection, id: &str) -> Result<Json<Value>> {
    let profile = db.query_row(
        "SELECT display_name,bio FROM profiles WHERE account_id=?1",
        [id],
        |r| {
            Ok(ProfileInput {
                display_name: r.get(0)?,
                bio: r.get(1)?,
            })
        },
    )?;
    let owned = db
        .query_row(
            &format!("{ARTIST_SELECT} WHERE a.owner_id=?1"),
            [id],
            artist_row,
        )
        .optional()?;
    Ok(Json(json!({"profile":profile,"artist":owned})))
}
pub(super) async fn profile(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    state
        .run(move |db| {
            let (id, _) = authenticate(db, &hash)?;
            profile_response(db, &id)
        })
        .await
}
pub(super) async fn save_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ProfileInput>,
) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    let name = clean_text(&input.display_name, 80, true, false)?;
    let bio = clean_text(&input.bio, 500, false, true)?;
    state
        .run(move |db| {
            let (id, _) = authenticate(db, &hash)?;
            db.execute(
                "UPDATE profiles SET display_name=?1,bio=?2 WHERE account_id=?3",
                params![name, bio, id],
            )?;
            profile_response(db, &id)
        })
        .await
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ArtistInput {
    pub(crate) symbol: String,
    pub(crate) name: String,
    pub(crate) genre: String,
    pub(crate) description: String,
    #[serde(default)]
    pub(crate) bio: String,
    #[serde(default)]
    pub(crate) image_url: String,
    #[serde(default)]
    pub(crate) website_url: String,
    #[serde(default)]
    pub(crate) music_url: String,
}
pub(crate) fn clean_url(value: &str, image: bool) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.len() > 512 || value.contains('\\') {
        return Err(invalid("Links must be valid public HTTPS URLs"));
    }
    if image
        && value.starts_with("/images/")
        && value[8..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && !value[8..].contains("..")
        && value.len() > 8
    {
        return Ok(value.to_owned());
    }
    let uri = value
        .parse::<axum::http::Uri>()
        .map_err(|_| invalid("Links must be valid public HTTPS URLs"))?;
    let host = uri
        .host()
        .ok_or_else(|| invalid("Links must be valid public HTTPS URLs"))?;
    let hostname = host.trim_end_matches('.').to_ascii_lowercase();
    let private_ip = hostname
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| match ip {
            std::net::IpAddr::V4(ip) => {
                ip.is_private()
                    || ip.is_loopback()
                    || ip.is_link_local()
                    || ip.is_unspecified()
                    || ip.is_broadcast()
                    || ip.is_multicast()
            }
            std::net::IpAddr::V6(ip) => {
                ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
                    || ip.to_ipv4_mapped().is_some()
            }
        });
    // Browsers interpret shortened, octal, hex and escaped numeric hosts as IPs.
    // Accept only canonical IPv4 literals or DNS labels with an alphabetic TLD
    // so the HTTP parser and the browser cannot disagree about the destination.
    let canonical_ip = hostname.parse::<std::net::Ipv4Addr>().is_ok();
    let dns_name = hostname.len() <= 253
        && hostname.contains('.')
        && hostname.rsplit('.').next().is_some_and(|label| {
            label.len() >= 2 && label.bytes().all(|b| b.is_ascii_alphabetic())
        })
        && hostname.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    if uri.scheme_str() != Some("https")
        || value.bytes().any(|b| b.is_ascii_whitespace() || b < 32)
        || uri.authority().is_some_and(|a| a.as_str().contains('@'))
        || hostname == "localhost"
        || hostname.ends_with(".localhost")
        || hostname.ends_with(".local")
        || !(canonical_ip || dns_name)
        || private_ip
    {
        return Err(invalid("Links must be valid public HTTPS URLs"));
    }
    Ok(value.to_owned())
}

pub(crate) fn prepare_artist_input(mut input: ArtistInput) -> Result<(ArtistInput, String)> {
    input.symbol = input.symbol.trim().to_ascii_uppercase();
    if !valid_symbol(&input.symbol) {
        return Err(invalid(
            "Symbol must be 3–12 uppercase letters or digits, starting with a letter",
        ));
    }
    input.name = clean_text(&input.name, 80, true, false)?;
    input.genre = clean_text(&input.genre, 40, true, false)?;
    input.description = clean_text(&input.description, 300, true, true)?;
    input.bio = clean_text(&input.bio, 1500, false, true)?;
    input.image_url = clean_url(&input.image_url, true)?;
    if input.image_url.is_empty() {
        input.image_url = "/images/user_profile.webp".into();
    }
    input.website_url = clean_url(&input.website_url, false)?;
    input.music_url = clean_url(&input.music_url, false)?;
    let serialized = serde_json::to_string(&input).map_err(|_| internal())?;
    Ok((input, serialized))
}

pub(super) async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ArtistInput>,
) -> Result<(StatusCode, Json<Value>)> {
    let hash = token_hash(&headers)?;
    let (input, serialized) = prepare_artist_input(input)?;
    state.run(move |db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (id,_)=authenticate(&tx,&hash)?;
        let existing:Option<(String,String)>=tx.query_row("SELECT symbol,registration_json FROM artists WHERE owner_id=?1",[&id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((symbol,original))=existing {
            if original!=serialized { return Err(conflict("This account already owns an artist profile")); }
            return Ok((StatusCode::OK,Json(json!({"artist":artist(&tx,&symbol,Some(&id))?,"mode":"paper"}))));
        }
        let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM markets WHERE symbol=?1)",[&input.symbol],|r|r.get(0))?;
        if exists { return Err(conflict("That symbol is already registered")); }
        tx.execute("INSERT INTO markets(symbol,name,genre) VALUES(?1,?2,?3)",params![input.symbol,input.name,input.genre])?;
        tx.execute("INSERT INTO artists(symbol,owner_id,username,description,bio,image_url,website_url,music_url,registration_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![input.symbol,id,format!("@{}",input.symbol.to_ascii_lowercase()),input.description,input.bio,input.image_url,input.website_url,input.music_url,serialized,now()])?;
        let result=artist(&tx,&input.symbol,Some(&id))?;
        tx.commit()?;
        Ok((StatusCode::CREATED,Json(json!({"artist":result,"mode":"paper"}))))
    }).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FollowInput {
    pub(crate) following: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ArtistUpdate {
    pub(crate) name: String,
    pub(crate) genre: String,
    pub(crate) description: String,
    pub(crate) bio: String,
    pub(crate) image_url: String,
    pub(crate) website_url: String,
    pub(crate) music_url: String,
    pub(crate) featured_release_id: Option<String>,
}

pub(crate) fn prepare_artist_update(mut input: ArtistUpdate) -> Result<ArtistUpdate> {
    input.name = clean_text(&input.name, 80, true, false)?;
    input.genre = clean_text(&input.genre, 40, true, false)?;
    input.description = clean_text(&input.description, 300, true, true)?;
    input.bio = clean_text(&input.bio, 1500, false, true)?;
    input.image_url = clean_url(&input.image_url, true)?;
    if input.image_url.is_empty() {
        input.image_url = "/images/user_profile.webp".into();
    }
    input.website_url = clean_url(&input.website_url, false)?;
    input.music_url = clean_url(&input.music_url, false)?;
    Ok(input)
}

pub(super) async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<ArtistUpdate>,
) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    let input = prepare_artist_update(input)?;
    state.run(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (id, _) = authenticate(&tx, &hash)?;
        let current = artist(&tx, &symbol, Some(&id))?;
        if current.owner_id.as_deref() != Some(&id) {
            return Err(ApiError(StatusCode::FORBIDDEN, "Only the artist owner can edit this page"));
        }
        if let Some(release_id) = &input.featured_release_id {
            let belongs: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM releases WHERE id=?1 AND symbol=?2)", params![release_id, symbol], |r| r.get(0))?;
            if !belongs { return Err(invalid("Choose a published release from this artist")); }
        }
        // Keep the original registration payload intact for lost-response retries.
        // Symbols, ownership, supply, reserves and receipts cannot be edited here.
        tx.execute("UPDATE markets SET name=?1,genre=?2 WHERE symbol=?3", params![input.name, input.genre, symbol])?;
        tx.execute("UPDATE artists SET description=?1,bio=?2,image_url=?3,website_url=?4,music_url=?5,featured_release_id=?6 WHERE symbol=?7", params![input.description,input.bio,input.image_url,input.website_url,input.music_url,input.featured_release_id,symbol])?;
        let result = artist(&tx, &symbol, Some(&id))?;
        tx.commit()?;
        Ok(Json(json!({"artist":result,"mode":"paper"})))
    }).await
}
pub(super) async fn follow(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<FollowInput>,
) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    state
        .run(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (id, _) = authenticate(&tx, &hash)?;
            let current = artist(&tx, &symbol, Some(&id))?;
            if input.following && !current.following {
                let count: u64 = tx.query_row(
                    "SELECT COUNT(*) FROM follows WHERE account_id=?1",
                    [&id],
                    |r| r.get(0),
                )?;
                if count >= 500 {
                    return Err(invalid("You can follow up to 500 artists"));
                }
                tx.execute(
                    "INSERT INTO follows(account_id,symbol,created_at) VALUES(?1,?2,?3)",
                    params![id, symbol, now()],
                )?;
            } else if !input.following {
                tx.execute(
                    "DELETE FROM follows WHERE account_id=?1 AND symbol=?2",
                    params![id, symbol],
                )?;
            }
            let result = artist(&tx, &symbol, Some(&id))?;
            tx.commit()?;
            Ok(Json(
                json!({"following":result.following,"follower_count":result.follower_count}),
            ))
        })
        .await
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReleaseInput {
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) description: String,
    #[serde(default)]
    pub(crate) preview_url: String,
    #[serde(default)]
    pub(crate) idempotency_key: Option<String>,
}
pub(crate) fn prepare_release_input(
    mut input: ReleaseInput,
) -> Result<(ReleaseInput, String, String)> {
    input.title = clean_text(&input.title, 120, true, false)?;
    input.description = clean_text(&input.description, 1200, false, true)?;
    input.preview_url = clean_url(&input.preview_url, false)?;
    let key = input
        .idempotency_key
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    if Uuid::parse_str(&key).is_err() {
        return Err(invalid("Idempotency key must be a UUID"));
    }
    input.idempotency_key = Some(key.clone());
    let serialized = serde_json::to_string(&input).map_err(|_| internal())?;
    Ok((input, key, serialized))
}

pub(super) async fn publish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<ReleaseInput>,
) -> Result<(StatusCode, Json<Value>)> {
    let hash = token_hash(&headers)?;
    let (input, key, serialized) = prepare_release_input(input)?;
    state.run(move |db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (id,_)=authenticate(&tx,&hash)?;
        let current=artist(&tx,&symbol,Some(&id))?;
        if current.owner_id.as_deref()!=Some(&id) { return Err(ApiError(StatusCode::FORBIDDEN,"Only the artist owner can publish releases")); }
        let existing:Option<String>=tx.query_row("SELECT request_json FROM releases WHERE symbol=?1 AND idempotency_key=?2",params![symbol,key],|r|r.get(0)).optional()?;
        if let Some(original)=existing {
            if original!=serialized { return Err(conflict("Idempotency key already used for a different release")); }
            let release=tx.query_row(&format!("{RELEASE_SELECT} WHERE r.symbol=?1 AND r.idempotency_key=?2"),params![symbol,key],release_row)?;
            return Ok((StatusCode::OK,Json(json!({"release":release}))));
        }
        let count:u64=tx.query_row("SELECT COUNT(*) FROM releases WHERE symbol=?1",[&symbol],|r|r.get(0))?;
        if count>=100 { return Err(invalid("This artist has reached the 100-release limit")); }
        let release=Release { id:Uuid::new_v4().to_string(),symbol,title:input.title,description:input.description,preview_url:input.preview_url,created_at:now(),artist_name:current.name };
        tx.execute("INSERT INTO releases(id,symbol,title,description,preview_url,created_at,idempotency_key,request_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",params![release.id,release.symbol,release.title,release.description,release.preview_url,release.created_at,key,serialized])?;
        tx.commit()?;
        Ok((StatusCode::CREATED,Json(json!({"release":release}))))
    }).await
}
pub(super) async fn feed(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    state.run(move |db| {
        let (id,_)=authenticate(db,&hash)?;
        let mut stmt=db.prepare(&format!("{ARTIST_SELECT} WHERE EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=?1){ARTIST_ORDER}"))?;
        let following=stmt.query_map([&id],artist_row)?.collect::<std::result::Result<Vec<_>,_>>()?;
        let mut stmt=db.prepare(&format!("{RELEASE_SELECT} WHERE EXISTS(SELECT 1 FROM follows f WHERE f.symbol=r.symbol AND f.account_id=?1) ORDER BY r.rowid DESC LIMIT 100"))?;
        let releases=stmt.query_map([id],release_row)?.collect::<std::result::Result<Vec<_>,_>>()?;
        Ok(Json(json!({"following":following,"releases":releases})))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_round_trips_and_rejects_non_canonical_inputs() {
        for sample in [
            b"a".as_slice(),
            b"ab",
            b"abc",
            b"hello world",
            br#"{"v":1}"#,
        ] {
            let encoded = base64url_encode(sample);
            assert!(!encoded.contains('='));
            assert_eq!(base64url_decode(&encoded).as_deref(), Some(sample));
        }
        for invalid in ["", "A", "TQ==", "TR", "TWF", "bad!char", "ab+cd/ef"] {
            assert!(base64url_decode(invalid).is_none(), "{invalid}");
        }
    }

    #[test]
    fn cursor_round_trips_and_validates_fields() {
        let demo = encode_cursor(0, "KAYTRA");
        let parsed = decode_cursor(&demo).unwrap();
        assert_eq!(parsed.rank, 1);
        assert_eq!(parsed.created_at, 0);
        assert_eq!(parsed.symbol, "KAYTRA");

        let creator = encode_cursor(1_700_000_000, "ART001");
        let parsed = decode_cursor(&creator).unwrap();
        assert_eq!(parsed.rank, 5);
        assert_eq!(parsed.created_at, 1_700_000_000);
        assert_eq!(parsed.symbol, "ART001");

        let wrong_version = base64url_encode(br#"{"v":2,"created_at":0,"symbol":"KINJI"}"#);
        let bad_symbol = base64url_encode(br#"{"v":1,"created_at":0,"symbol":"bad!"}"#);
        let extra_field = base64url_encode(br#"{"v":1,"created_at":0,"symbol":"KINJI","x":1}"#);
        let overflow_time =
            base64url_encode(br#"{"v":1,"created_at":18446744073709551615,"symbol":"KINJI"}"#);
        let oversized = "A".repeat(MAX_CURSOR_LEN + 1);
        for bad in [
            "",
            "not-valid!!!",
            "e30",
            &wrong_version,
            &bad_symbol,
            &extra_field,
            &overflow_time,
            &oversized,
        ] {
            let err = decode_cursor(bad).unwrap_err();
            assert_eq!(err.0, StatusCode::BAD_REQUEST, "{bad}");
        }
    }
}
