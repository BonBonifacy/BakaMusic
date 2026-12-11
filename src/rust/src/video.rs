//! Capability-scoped binary video frames; Chromium owns the companion audio clock.
use axum::{
    Router,
    body::Body,
    extract::{Path, Query, State},
    http::{Response, StatusCode},
    routing::get,
};
use baka_video::{ClockSnapshot, Session};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Semaphore;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    token: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Control {
    token: String,
    current_time: f64,
    playing: bool,
    speed: f64,
    serial: u64,
    revision: u64,
    visible: bool,
}
struct Active {
    video: Session,
    token: String,
    server: Mutex<Option<tokio::task::AbortHandle>>,
    polls: Semaphore,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
impl Active {
    fn stop(&self) {
        self.video.close();
        if let Some(server) = self.server.lock().unwrap_or_else(|e| e.into_inner()).take() {
            server.abort();
        }
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        self.stop();
    }
}
pub struct VideoRuntime {
    sessions: Mutex<HashMap<String, Arc<Active>>>,
    slots: Arc<Semaphore>,
}
impl Default for VideoRuntime {
    fn default() -> Self {
        Self::new()
    }
}
impl Drop for VideoRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}
impl VideoRuntime {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(2)),
        }
    }
    pub fn stop(&self) {
        for session in std::mem::take(&mut *self.sessions.lock().unwrap_or_else(|e| e.into_inner()))
            .into_values()
        {
            session.stop();
        }
    }
    pub fn close(&self, params: Value) -> super::Result<Value> {
        let input: Identity = super::parse(params)?;
        if let Some(session) = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&input.token)
        {
            session.stop();
        }
        Ok(json!({}))
    }
    pub fn control(&self, params: Value) -> super::Result<Value> {
        let input: Control = super::parse(params)?;
        let active = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&input.token)
            .cloned()
            .ok_or_else(|| error("VIDEO_CLOSED", "Video session closed"))?;
        active
            .video
            .control(ClockSnapshot {
                current_time: input.current_time,
                playing: input.playing,
                speed: input.speed,
                serial: input.serial,
                revision: input.revision,
                visible: input.visible,
            })
            .map_err(|message| error("VIDEO_CLOCK", message))?;
        Ok(json!({}))
    }
    pub async fn dispatch(&self, method: &str, params: Value) -> super::Result<Value> {
        match method {
            "video.close" => return self.close(params),
            "video.control" => return self.control(params),
            "video.probe" | "video.open" => {}
            _ => return Err(super::Error::invalid("Unknown video method")),
        }
        let input: Input = super::parse(params)?;
        if input.url.len() > 32 * 1024 || input.headers.len() > 64 {
            return Err(super::Error::invalid(
                "Video source parameters exceed limits",
            ));
        }
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| error("VIDEO_BUSY", "Close another video session first"))?;
        if method == "video.probe" {
            let (send, receive) = tokio::sync::oneshot::channel();
            std::thread::Builder::new()
                .name("video-probe".into())
                .stack_size(16 * 1024 * 1024)
                .spawn(move || {
                    let _permit = permit;
                    let _ = send.send(baka_video::probe(&input.url, &input.headers));
                })
                .map_err(|_| error("VIDEO_WORKER", "Cannot start video probe"))?;
            return match receive
                .await
                .map_err(|_| error("VIDEO_WORKER", "Video probe stopped"))?
                .map_err(|message| error("VIDEO_PROBE", message))?
            {
                Some(info) => {
                    let mut value = serde_json::to_value(info).unwrap();
                    value["supported"] = json!(true);
                    Ok(value)
                }
                None => Ok(json!({"supported":false})),
            };
        }
        let video = Session::open(input.url, input.headers)
            .map_err(|message| error("VIDEO_OPEN", message))?;
        // Dropping this future drops Session and cancels its worker before publication.
        let mut info = serde_json::to_value(
            video
                .ready()
                .await
                .map_err(|message| error("VIDEO_OPEN", message))?,
        )
        .map_err(|_| error("VIDEO_OPEN", "Invalid video metadata"))?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| error("VIDEO_LISTENER", "Cannot open video loopback listener"))?;
        let address = listener
            .local_addr()
            .map_err(|_| error("VIDEO_LISTENER", "Cannot inspect video listener"))?;
        let mut random = [0; 24];
        getrandom::fill(&mut random)
            .map_err(|_| error("VIDEO_TOKEN", "Cannot generate video capability"))?;
        let token = hex::encode(random);
        let active = Arc::new(Active {
            video,
            token: token.clone(),
            server: Mutex::new(None),
            polls: Semaphore::new(2),
            _permit: permit,
        });
        let router = Router::new()
            .route("/{token}", get(http_frame))
            .with_state(active.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        *active.server.lock().unwrap_or_else(|e| e.into_inner()) = Some(server.abort_handle());
        info["token"] = json!(token);
        info["url"] = json!(format!("http://{address}/{token}"));
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(token, active);
        Ok(info)
    }
}
fn error(code: &'static str, message: impl Into<String>) -> super::Error {
    super::Error::new(-32021, code, message)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FrameQuery {
    after: Option<u64>,
}
fn response(status: StatusCode, body: Body) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("cache-control", "no-store")
        .header("access-control-allow-origin", "*")
        .header(
            "access-control-expose-headers",
            "X-Baka-Frame-Id,X-Baka-Width,X-Baka-Height,X-Baka-Time,X-Baka-Revision,X-Baka-Eof",
        )
        .header("content-type", "application/octet-stream")
        .body(body)
        .unwrap()
}
async fn http_frame(
    State(active): State<Arc<Active>>,
    Path(token): Path<String>,
    Query(query): Query<FrameQuery>,
) -> Response<Body> {
    if token != active.token {
        return response(StatusCode::NOT_FOUND, Body::empty());
    }
    let Ok(_permit) = active.polls.try_acquire() else {
        return response(StatusCode::TOO_MANY_REQUESTS, Body::empty());
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut seen = None;
    loop {
        // Register before inspecting frame/error, avoiding notification races.
        let changed = active.video.presentation_after(seen);
        tokio::pin!(changed);
        if active.video.is_closed() {
            return response(StatusCode::GONE, Body::empty());
        }
        if let Some(error) = active.video.error() {
            return response(StatusCode::UNPROCESSABLE_ENTITY, Body::from(error));
        }
        if let Some(frame) = active
            .video
            .frame()
            .filter(|frame| Some(frame.id) != query.after)
        {
            let mut out = response(
                StatusCode::OK,
                Body::from(bytes::Bytes::from_owner(frame.rgba)),
            );
            for (name, value) in [
                ("x-baka-frame-id", frame.id.to_string()),
                ("x-baka-width", frame.width.to_string()),
                ("x-baka-height", frame.height.to_string()),
                ("x-baka-time", frame.time.to_string()),
                ("x-baka-revision", frame.revision.to_string()),
            ] {
                out.headers_mut().insert(
                    axum::http::HeaderName::from_static(name),
                    value.parse().unwrap(),
                );
            }
            return out;
        }
        if active.video.eof() {
            let mut out = response(StatusCode::NO_CONTENT, Body::empty());
            out.headers_mut()
                .insert("x-baka-eof", "true".parse().unwrap());
            return out;
        }
        match tokio::time::timeout_at(deadline, &mut changed).await {
            Ok(Some(revision)) => seen = Some(revision),
            Ok(None) => return response(StatusCode::GONE, Body::empty()),
            Err(_) => return response(StatusCode::NO_CONTENT, Body::empty()),
        }
    }
}
