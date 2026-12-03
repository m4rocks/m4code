//! Renders single-use pairing links as crisp black-on-white QR PNGs for desktop Settings.
use image::{ColorType, GrayImage, ImageEncoder, Luma, codecs::png::PngEncoder};
use qrcode::{Color, EcLevel, QrCode};

/// Fragment keeps the single-use pairing token out of HTTP requests, Referer headers and logs.
pub fn pairing_url(origin: &str, token: &str) -> String {
    format!("{}/#pair={token}", origin.trim_end_matches('/'))
}

/// Encode `data` into a monochrome PNG with a 4-module quiet zone so phone cameras scan reliably on dark themes.
/// Returns `(png_bytes, pixel_side)` so the UI can size it at an integer ratio (`side / 2`) without blurring.
pub fn render_png(data: &str) -> Result<(Vec<u8>, u32), String> {
    let code = QrCode::with_error_correction_level(data.as_bytes(), EcLevel::M).map_err(|e| e.to_string())?;
    let modules = code.width();
    let quiet = 4usize;
    let scale = 6usize;
    let side = ((modules + quiet * 2) * scale) as u32;
    let mut img = GrayImage::from_pixel(side, side, Luma([255u8]));
    for y in 0..modules {
        for x in 0..modules {
            if code[(x, y)] == Color::Dark {
                let px0 = ((x + quiet) * scale) as u32;
                let py0 = ((y + quiet) * scale) as u32;
                for dy in 0..scale as u32 {
                    for dx in 0..scale as u32 {
                        img.put_pixel(px0 + dx, py0 + dy, Luma([0u8]));
                    }
                }
            }
        }
    }
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(img.as_raw(), side, side, ColorType::L8.into())
        .map_err(|e| e.to_string())?;
    Ok((out, side))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_url_uses_fragment_and_png_has_quiet_zone() {
        let url = pairing_url("https://box.tail.ts.net:8734/", "0123456789abcdef0123456789abcdef");
        assert_eq!(url, "https://box.tail.ts.net:8734/#pair=0123456789abcdef0123456789abcdef");
        let (bytes, side) = render_png(&url).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap().to_luma8();
        assert_eq!(decoded.width(), side);
        assert_eq!(decoded.height(), side);
        assert_eq!(decoded.get_pixel(0, 0).0, [255], "top-left corner must be white quiet zone");
        assert!(decoded.pixels().any(|p| p.0 == [0]), "QR must contain dark modules");
    }
}
