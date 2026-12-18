use super::ProfilePreview;
use anyhow::{Context, Result};
use quick_xml::events::Event;
use quick_xml::Reader;
use std::path::PathBuf;

/// Locate FileZilla's `sitemanager.xml` for the current user. FileZilla
/// stores its config under platform-conventional config dirs:
///   - Windows: %APPDATA%\FileZilla\sitemanager.xml
///   - macOS:   ~/Library/Application Support/FileZilla/sitemanager.xml
///   - Linux:   ~/.config/filezilla/sitemanager.xml (or ~/.filezilla/ on
///     older installs — we check both)
pub fn default_path() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return Some(PathBuf::from(appdata).join("FileZilla").join("sitemanager.xml"));
        }
    }
    if cfg!(target_os = "macos") {
        if let Some(home) = dirs::home_dir() {
            return Some(
                home.join("Library")
                    .join("Application Support")
                    .join("FileZilla")
                    .join("sitemanager.xml"),
            );
        }
    }
    // Linux + fallback
    let cfg = dirs::config_dir().map(|c| c.join("filezilla").join("sitemanager.xml"));
    if let Some(p) = cfg.as_ref() {
        if p.exists() {
            return cfg;
        }
    }
    if let Some(home) = dirs::home_dir() {
        let legacy = home.join(".filezilla").join("sitemanager.xml");
        if legacy.exists() {
            return Some(legacy);
        }
    }
    cfg
}

pub fn parse_file(path: &PathBuf) -> Result<Vec<ProfilePreview>> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("Couldn't read {}", path.display()))?;
    parse(&text)
}

/// FileZilla's sitemanager.xml is a nested tree of <Folder> and <Server>
/// nodes. We walk it depth-first and collect every <Server>, attaching the
/// folder breadcrumb to the preview's `note` field.
pub fn parse(xml: &str) -> Result<Vec<ProfilePreview>> {
    // Text is not trimmed per event: an entity (`&amp;`) splits a value into
    // several Text / GeneralRef events, and trimming each piece would eat the
    // spaces around it. The pieces collect in `pending` and are trimmed whole
    // at the next tag.
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();

    let mut out: Vec<ProfilePreview> = Vec::new();
    let mut folder_stack: Vec<String> = Vec::new();
    let mut current_server: Option<ServerAccum> = None;
    let mut current_field: Option<String> = None;
    let mut expecting_folder_name = false;
    let mut pending = String::new();

    loop {
        let event = reader.read_event_into(&mut buf);
        if matches!(event, Ok(Event::Start(_)) | Ok(Event::End(_)) | Ok(Event::Empty(_)) | Ok(Event::Eof)) {
            let txt = std::mem::take(&mut pending);
            let txt = txt.trim();
            if !txt.is_empty() {
                if expecting_folder_name {
                    if let Some(slot) = folder_stack.last_mut() {
                        *slot = txt.to_string();
                    }
                    expecting_folder_name = false;
                } else if let (Some(server), Some(field)) =
                    (current_server.as_mut(), current_field.as_ref())
                {
                    server.set(field, txt);
                }
            }
        }
        match event {
            Ok(Event::Start(e)) => {
                let name = e.name().as_ref().to_string();
                match name.as_str() {
                    "Folder" => {
                        // The Folder element contains a text node *before*
                        // its child <Server>/<Folder> entries — that text is
                        // the folder's display name. We can't easily peek;
                        // we set a flag and grab the next Text event.
                        expecting_folder_name = true;
                        folder_stack.push(String::new());
                    }
                    "Server" => {
                        current_server = Some(ServerAccum::default());
                    }
                    _ => {
                        current_field = Some(name);
                    }
                }
            }
            Ok(Event::Text(t)) => pending.push_str(&t.xml10_content()),
            Ok(Event::GeneralRef(r)) => pending.push_str(&crate::xml_text::general_ref_text(&r)),
            Ok(Event::CData(c)) => pending.push_str(&c.xml10_content()),
            Ok(Event::End(e)) => {
                let name = e.name().as_ref().to_string();
                match name.as_str() {
                    "Folder" => {
                        folder_stack.pop();
                    }
                    "Server" => {
                        if let Some(server) = current_server.take() {
                            if let Some(preview) = server.into_preview(&folder_stack) {
                                out.push(preview);
                            }
                        }
                    }
                    _ => {
                        current_field = None;
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(e) => {
                return Err(anyhow::anyhow!(
                    "sitemanager.xml parse error at {}: {e}",
                    reader.buffer_position()
                ));
            }
        }
        buf.clear();
    }
    Ok(out)
}

#[derive(Default)]
struct ServerAccum {
    name: Option<String>,
    host: Option<String>,
    port: Option<u16>,
    protocol: Option<u8>,
    user: Option<String>,
    encoding_type: Option<String>,
    custom_encoding: Option<String>,
    pasv_mode: Option<String>,
}

impl ServerAccum {
    fn set(&mut self, field: &str, value: &str) {
        if value.is_empty() {
            return;
        }
        match field {
            "Name" => self.name = Some(value.to_string()),
            "Host" => self.host = Some(value.to_string()),
            "Port" => self.port = value.parse().ok(),
            "Protocol" => self.protocol = value.parse().ok(),
            "User" => self.user = Some(value.to_string()),
            "EncodingType" => self.encoding_type = Some(value.to_string()),
            "CustomEncoding" => self.custom_encoding = Some(value.to_string()),
            "PasvMode" => self.pasv_mode = Some(value.to_string()),
            _ => {}
        }
    }

    fn into_preview(self, folder_stack: &[String]) -> Option<ProfilePreview> {
        let host = self.host?;
        // FileZilla protocol numeric ids (see FileZilla source, ServerProtocol):
        //   0  = FTP
        //   1  = SFTP
        //   3  = FTPES (explicit FTP over TLS)
        //   4  = FTPS  (implicit FTP over TLS) — Faro's "ftps" is explicit
        //        only, so importing it would give a profile that never connects
        //   6  = STORJ + various — out of scope for us
        let (proto, default_port): (&str, u16) = match self.protocol.unwrap_or(0) {
            1 => ("sftp", 22),
            3 => ("ftps", 21),
            0 => ("ftp", 21),
            _ => return None, // unsupported protocol
        };

        let mut p = ProfilePreview::new(self.name.unwrap_or_else(|| host.clone()));
        p.protocol = proto.into();
        p.host = host;
        p.port = self.port.unwrap_or(default_port);
        p.username = self.user.unwrap_or_default();
        // FileZilla's per-site charset: Auto | UTF-8 | Custom + CustomEncoding.
        if proto != "sftp" {
            p.ftp_encoding = match self.encoding_type.as_deref() {
                Some(t) if t.eq_ignore_ascii_case("UTF-8") => Some("utf-8".into()),
                Some(t) if t.eq_ignore_ascii_case("Custom") => self.custom_encoding,
                _ => None,
            };
            // MODE_DEFAULT / MODE_PASSIVE / MODE_ACTIVE.
            p.ftp_active_mode = (self.pasv_mode.as_deref() == Some("MODE_ACTIVE")).then_some(true);
        }
        let breadcrumb = folder_stack
            .iter()
            .filter(|s| !s.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join(" / ");
        p.note = if breadcrumb.is_empty() {
            Some("from FileZilla".to_string())
        } else {
            Some(format!("FileZilla: {breadcrumb}"))
        };
        Some(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn carries_ftp_charset() {
        let xml = r#"<?xml version="1.0"?>
<FileZilla3><Servers>
  <Server><Host>a.example</Host><Protocol>0</Protocol><EncodingType>Custom</EncodingType><CustomEncoding>ISO-8859-1</CustomEncoding><Name>a</Name></Server>
  <Server><Host>b.example</Host><Protocol>0</Protocol><EncodingType>UTF-8</EncodingType><Name>b</Name></Server>
  <Server><Host>c.example</Host><Protocol>3</Protocol><EncodingType>Auto</EncodingType><PasvMode>MODE_ACTIVE</PasvMode><Name>c</Name></Server>
  <Server><Host>d.example</Host><Protocol>4</Protocol><Port>990</Port><Name>implicit</Name></Server>
</Servers></FileZilla3>"#;
        let got: Vec<_> = parse(xml)
            .unwrap()
            .into_iter()
            .map(|p| (p.ftp_encoding, p.ftp_active_mode))
            .collect();
        assert_eq!(
            got,
            vec![
                (Some("ISO-8859-1".into()), None),
                (Some("utf-8".into()), None),
                (None, Some(true)),
            ]
        );
    }

    #[test]
    fn entities_keep_their_surrounding_spaces() {
        let xml = r#"<?xml version="1.0"?>
<FileZilla3><Servers>
  <Folder expanded="1">Clients &amp; Partners
    <Server>
      <Host>a.example</Host><Protocol>1</Protocol>
      <User>ops</User><Name>Tom &amp; Jerry &#38; Co</Name>
    </Server>
  </Folder>
</Servers></FileZilla3>"#;
        let got = parse(xml).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "Tom & Jerry & Co");
        assert_eq!(got[0].host, "a.example");
        assert_eq!(got[0].username, "ops");
        assert!(
            format!("{:?}", got[0]).contains("Clients & Partners"),
            "folder breadcrumb kept: {:?}",
            got[0]
        );
    }
}
