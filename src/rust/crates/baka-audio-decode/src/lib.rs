pub mod decoders;
pub mod mp4_track;
pub mod source;
#[derive(Debug, Clone, thiserror::Error)]
#[error("{code}: {message}")]
pub struct PlaybackError {
    pub code: &'static str,
    pub message: String,
}
impl PlaybackError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}
pub type Result<T> = std::result::Result<T, PlaybackError>;
