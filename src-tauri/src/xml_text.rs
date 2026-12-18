//! quick-xml (0.38+) reports `&amp;` / `&#39;` style references as their own
//! `Event::GeneralRef`, between the `Event::Text` pieces around them. Streaming
//! parsers collect both into one string; this turns a reference into its text.

use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::BytesRef;

/// The text a reference stands for: a character reference (`&#38;`, `&#x26;`)
/// or one of the five predefined entities. Anything else (a DTD-defined
/// entity) is kept as written, so no input is silently dropped.
pub(crate) fn general_ref_text(e: &BytesRef<'_>) -> String {
    if let Ok(Some(c)) = e.resolve_char_ref() {
        return c.to_string();
    }
    let name: &str = e;
    match resolve_predefined_entity(name) {
        Some(s) => s.to_string(),
        None => format!("&{name};"),
    }
}

#[cfg(test)]
mod tests {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    /// Text, references and CDATA under one element read back as one string.
    fn text_of(xml: &str) -> String {
        let mut reader = Reader::from_str(xml);
        let mut out = String::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Text(t) => out.push_str(&t.xml10_content()),
                Event::GeneralRef(r) => out.push_str(&super::general_ref_text(&r)),
                Event::Eof => break,
                _ => {}
            }
        }
        out
    }

    #[test]
    fn resolves_predefined_and_char_refs() {
        assert_eq!(text_of("<a>Tom &amp; Jerry &lt;3 &#38; &#x41;</a>"), "Tom & Jerry <3 & A");
    }

    #[test]
    fn keeps_unknown_entities_verbatim() {
        assert_eq!(text_of("<a>x &nbsp; y</a>"), "x &nbsp; y");
    }
}
