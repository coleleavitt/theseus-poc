//! Lone surrogates. JavaScript strings are UTF-16 and may hold half of a
//! surrogate pair (`JSON.parse('"\ud83d"')`); Rust strings cannot. Every
//! string in the port is therefore encoded: a lone surrogate is two
//! characters from the end of plane 16, [`MARK`] and then U+10F000 plus its
//! offset from U+D800, and a real [`MARK`] is itself twice. The steps are
//! decoded when printed.

use std::borrow::Cow;

/// The character that starts an encoded lone surrogate.
pub const MARK: char = '\u{10FFFF}';
const BASE: u32 = 0x10F000;

/// Pushes code point `c`, which may be a lone surrogate, encoded.
fn push(out: &mut String, c: u32) {
    match char::from_u32(c) {
        Some(MARK) => out.extend([MARK, MARK]),
        Some(c) => out.push(c),
        None => out.extend([
            MARK,
            char::from_u32(BASE + c - 0xD800).expect("a surrogate maps into plane 16"),
        ]),
    }
}

/// Text that holds no lone surrogate (text off the network), encoded.
pub fn encode(s: &str) -> Cow<'_, str> {
    if s.contains(MARK) {
        Cow::Owned(s.replace(MARK, "\u{10FFFF}\u{10FFFF}"))
    } else {
        Cow::Borrowed(s)
    }
}

/// The UTF-16 code units of an encoded string.
pub fn units(s: &str) -> impl Iterator<Item = u16> + '_ {
    let mut chars = s.chars();
    let mut trail = None;
    std::iter::from_fn(move || {
        if let Some(unit) = trail.take() {
            return Some(unit);
        }
        let c = chars.next()?;
        if c == MARK {
            let next = chars.next().expect("an encoded string never ends in a lone MARK");
            if next != MARK {
                return Some((u32::from(next) - BASE + 0xD800) as u16);
            }
        }
        let mut buf = [0; 2];
        let encoded = c.encode_utf16(&mut buf);
        trail = encoded.get(1).copied();
        Some(encoded[0])
    })
}

/// The encoded string of one code unit.
pub fn unit_string(unit: u16) -> String {
    let mut out = String::new();
    push(&mut out, u32::from(unit));
    out
}

/// An encoded string with each lone surrogate as a lowercase `\udxxx`
/// escape, as `JSON.stringify` writes it; surrogates that meet as a pair are
/// the character they make. The result is still encoded.
pub fn escape_lone(s: &str) -> Cow<'_, str> {
    if !s.contains(MARK) {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    for c in char::decode_utf16(units(s)) {
        match c {
            Ok(c) => push(&mut out, u32::from(c)),
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    Cow::Owned(out)
}

/// An encoded string as plain text: each lone surrogate as a `\udxxx`
/// escape, each [`MARK`] once.
pub fn decode(s: &str) -> Cow<'_, str> {
    match escape_lone(s) {
        Cow::Borrowed(s) => Cow::Borrowed(s),
        Cow::Owned(s) => Cow::Owned(s.replace("\u{10FFFF}\u{10FFFF}", "\u{10FFFF}")),
    }
}
