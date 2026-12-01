//! JSON text the way the legacy service writes it (`JSON.stringify`).

use std::io;

use serde::Serialize;
use serde_json::ser::{CompactFormatter, Formatter, Serializer};

/// Compact JSON, with integral floats written without a fraction (`1.0`
/// becomes `1`), as JavaScript numbers print.
pub fn to_string<T: Serialize + ?Sized>(value: &T) -> String {
    write_with(value, JsFormatter)
}

pub(crate) fn write_with<T: Serialize + ?Sized, F: Formatter>(value: &T, formatter: F) -> String {
    let mut out = Vec::new();
    let mut serializer = Serializer::with_formatter(&mut out, formatter);
    value
        .serialize(&mut serializer)
        .expect("serializing a value to memory cannot fail");
    String::from_utf8(out).expect("serde_json writes UTF-8")
}

/// The compact formatter, except for integral floats.
pub(crate) struct JsFormatter;

impl Formatter for JsFormatter {
    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        write_js_f64(writer, value)
    }
}

pub(crate) fn write_js_f64<W: ?Sized + io::Write>(writer: &mut W, value: f64) -> io::Result<()> {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        write!(writer, "{value:.0}")
    } else {
        CompactFormatter.write_f64(writer, value)
    }
}
