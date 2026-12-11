//! Port and address helpers. Port of `freePort`, `canConnect`, `canBind` and
//! `isLoopback` from `pgdocker.ts`.

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use tokio::net::{TcpListener, TcpStream};

/// Ask the OS for a free ephemeral port on the loopback interface.
pub async fn free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    Ok(listener.local_addr()?.port())
}

/// Whether a TCP connection to `host:port` succeeds within `timeout`.
pub async fn can_connect(host: &str, port: u16, timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, TcpStream::connect((host, port))).await,
        Ok(Ok(_))
    )
}

/// Whether `addr:port` can be bound on this machine. Used to tell whether the
/// Docker bridge gateway exists here, as it does on plain Linux Docker.
pub async fn can_bind(addr: IpAddr, port: u16) -> bool {
    TcpListener::bind(SocketAddr::new(addr, port)).await.is_ok()
}

/// Poll until something accepts connections on `host:port`, or `timeout` passes.
pub async fn wait_for_port(host: &str, port: u16, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if can_connect(host, port, Duration::from_secs(1)).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    false
}

pub fn is_loopback(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1" | "[::1]" | "0.0.0.0"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn free_port_is_bindable() {
        let port = free_port().await.unwrap();
        assert!(port > 0);
        assert!(can_bind("127.0.0.1".parse().unwrap(), port).await);
    }

    #[tokio::test]
    async fn connects_to_a_listener() {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(can_connect("127.0.0.1", port, Duration::from_secs(1)).await);
    }

    #[test]
    fn loopback_names() {
        assert!(is_loopback("LOCALHOST"));
        assert!(is_loopback("::1"));
        assert!(!is_loopback("db.example.com"));
    }
}
