//! 只为在线媒体的 HTTPS 域名识别虚拟网卡，不将隧道地址当作公网 IP。
use crate::network_address::is_blocked_ip;
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket},
    time::Duration,
};
use url::{Host, Url};

const DENIED: &str = "MEDIA_DESTINATION";
const TIMEOUT: Duration = Duration::from_secs(30);

fn public(ip: IpAddr) -> bool {
    if is_blocked_ip(ip) {
        return false;
    }
    match ip {
        IpAddr::V4(v4) => !matches!(v4.octets(), [192, 88, 99, _]),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            (0x2000..=0x3fff).contains(&s[0])
                && !(s[0] == 0x2001 && s[1] < 0x200)
                && s[0] != 0x2002
                && !(s[0] == 0x3fff && s[1] < 0x1000)
        }
    }
}

pub(crate) fn allowed_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 16_384
    {
        return false;
    }
    match url.host() {
        Some(Host::Domain(domain)) => {
            let domain = domain.trim_end_matches('.');
            domain.contains('.')
                && !["localhost", "local", "internal", "home", "home.arpa", "lan"]
                    .iter()
                    .any(|suffix| {
                        domain == *suffix
                            || domain
                                .strip_suffix(suffix)
                                .is_some_and(|s| s.ends_with('.'))
                    })
        }
        Some(Host::Ipv4(ip)) => public(ip.into()),
        Some(Host::Ipv6(ip)) => public(ip.into()),
        None => false,
    }
}

const TUNNEL_V6: u128 = 0xfdfe_dcba_9876_0000_0000_0000_0000_0000;

fn tunnel(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            (Ipv4Addr::new(198, 18, 0, 4)..=Ipv4Addr::new(198, 19, 255, 254)).contains(&ip)
        }
        IpAddr::V6(ip) => (TUNNEL_V6 + 4..=TUNNEL_V6 + 0x1fffe).contains(&u128::from(ip)),
    }
}

// UDP connect 只查询系统选用的源地址，不发送数据。
fn route_source(target: SocketAddr) -> Option<IpAddr> {
    let any: IpAddr = if target.is_ipv4() {
        Ipv4Addr::UNSPECIFIED.into()
    } else {
        Ipv6Addr::UNSPECIFIED.into()
    };
    let socket = UdpSocket::bind((any, 0)).ok()?;
    socket.connect(target).ok()?;
    Some(socket.local_addr().ok()?.ip())
}

fn checked_route(
    url: &Url,
    addresses: &mut Vec<SocketAddr>,
    source: impl FnOnce(SocketAddr) -> Option<IpAddr>,
) -> Result<Option<IpAddr>, &'static str> {
    if !allowed_url(url) || addresses.is_empty() {
        return Err(DENIED);
    }
    if addresses.iter().all(|a| public(a.ip())) {
        return Ok(None);
    }
    if url.scheme() != "https"
        || url.domain().is_none()
        || !addresses.iter().all(|a| tunnel(a.ip()))
    {
        return Err(DENIED);
    }
    let address = addresses
        .iter()
        .find(|a| a.is_ipv4())
        .copied()
        .unwrap_or(addresses[0]);
    let local = source(address).ok_or(DENIED)?;
    let valid = match local {
        IpAddr::V4(v4) => address.is_ipv4() && matches!(v4.octets(), [198, 18, 0, 1 | 2]),
        IpAddr::V6(v6) => {
            address.is_ipv6() && (TUNNEL_V6 + 1..=TUNNEL_V6 + 2).contains(&u128::from(v6))
        }
    };
    if !valid {
        return Err(DENIED);
    }
    addresses.clear();
    addresses.push(address);
    Ok(Some(local))
}

pub(crate) async fn client(url: &Url) -> Result<reqwest::Client, &'static str> {
    if !allowed_url(url) {
        return Err(DENIED);
    }
    let mut builder = reqwest::Client::builder()
        .user_agent(concat!("Tau-Mobile/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    if let Some(host) = url.domain() {
        let port = url.port_or_known_default().ok_or(DENIED)?;
        #[cfg(test)]
        if host == "media-transport.test" {
            return builder
                .resolve(host, SocketAddr::from((Ipv4Addr::LOCALHOST, port)))
                .build()
                .map_err(|_| DENIED);
        }
        let mut addresses: Vec<_> =
            tokio::time::timeout(TIMEOUT, tokio::net::lookup_host((host, port)))
                .await
                .map_err(|_| "FETCH_TIMEOUT")?
                .map_err(|_| "FETCH_CONNECT")?
                .collect();
        if let Some(local) = checked_route(url, &mut addresses, route_source)? {
            builder = builder.local_address(local);
        }
        builder = builder.resolve_to_addrs(host, &addresses);
    }
    builder.build().map_err(|_| DENIED)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn route(
        raw: &str,
        targets: &[&str],
        local: &str,
    ) -> Result<(Vec<SocketAddr>, Option<IpAddr>), &'static str> {
        let url = Url::parse(raw).unwrap();
        let mut addrs = targets
            .iter()
            .map(|ip| SocketAddr::new(ip.parse().unwrap(), 443))
            .collect();
        let bind = checked_route(&url, &mut addrs, |_| local.parse().ok())?;
        Ok((addrs, bind))
    }
    #[test]
    fn only_a_verified_https_tunnel_supplies_a_bound_media_address() {
        let url = "https://cdn.test:443/file";
        let targets = ["fdfe:dcba:9876::107", "198.18.1.7"];
        let (selected, source) = route(url, &targets, "198.18.0.1").unwrap();
        assert_eq!(selected, ["198.18.1.7:443".parse::<SocketAddr>().unwrap()]);
        assert_eq!(source.unwrap().to_string(), "198.18.0.1");
        let (_, source) = route(url, &targets[..1], "fdfe:dcba:9876::1").unwrap();
        assert_eq!(source.unwrap().to_string(), "fdfe:dcba:9876::1");
        assert!(route(url, &targets, "10.0.0.3").is_err());
        for raw in [
            "http://cdn.test",
            "https://198.18.1.7",
            "https://[fdfe:dcba:9876::107]",
            "https://nas.home.arpa",
            "https://local",
            "https://user@cdn.test",
        ] {
            assert!(route(raw, &targets, "198.18.0.1").is_err(), "{raw}");
        }
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "198.18.0.2",
            "fd00::1",
            "::ffff:127.0.0.1",
            "93.184.216.34",
        ] {
            assert!(
                route(url, &["198.18.1.7", ip], "198.18.0.1").is_err(),
                "{ip}"
            );
        }
        assert!(route(url, &["93.184.216.34", "192.168.1.1"], "198.18.0.1").is_err());
        assert_eq!(
            route(url, &["93.184.216.34"], "198.18.0.1").unwrap().1,
            None
        );
    }
}
