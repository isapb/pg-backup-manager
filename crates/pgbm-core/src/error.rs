use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// A failure we detected and described ourselves (the scripts' `fail()`).
    #[error("{0}")]
    Msg(String),

    #[error("{path} is a directory but has no toc.dat; not a directory-format dump")]
    NotADirectoryDump { path: PathBuf },

    #[error("{path} is empty")]
    EmptyFile { path: PathBuf },

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

/// Shorthand for returning an [`Error::Msg`].
pub fn fail<T>(msg: impl Into<String>) -> Result<T> {
    Err(Error::Msg(msg.into()))
}
