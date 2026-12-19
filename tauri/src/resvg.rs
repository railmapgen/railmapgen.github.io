use resvg::{
    tiny_skia::{Color, Pixmap, Transform},
    usvg::{fontdb, FontdbResolver, Options, Resolvers, Tree},
};
use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::svg_transform::transform_svg;

// Cap iOS exports at a 2 GiB RGBA8 pixel buffer to fail gracefully before Jetsam
// termination; desktop intentionally leaves large-image rendering uncapped.
#[cfg(target_os = "ios")]
const MAX_RENDER_PIXELS: u64 = 2 * 1024 * 1024 * 1024 / 4;

#[tauri::command]
pub async fn render_image(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    svg_string: String,
    scale: f32,
    is_transparent: bool,
    is_system_fonts_only: bool,
) -> Result<(), String> {
    let result = render_and_export(
        app_handle,
        &window,
        svg_string,
        scale,
        is_transparent,
        is_system_fonts_only,
    )
    .await;
    if let Err(error) = &result {
        let _ = crate::file_export::report_error(&window, error.clone()).await;
    }
    result
}

async fn render_and_export(
    app_handle: tauri::AppHandle,
    window: &tauri::WebviewWindow,
    svg_string: String,
    scale: f32,
    is_transparent: bool,
    is_system_fonts_only: bool,
) -> Result<(), String> {
    let png_bytes = tauri::async_runtime::spawn_blocking(move || {
        render_png(
            app_handle,
            svg_string,
            scale,
            is_transparent,
            is_system_fonts_only,
        )
    })
    .await
    .map_err(|error| format!("Image rendering failed: {error}"))??;

    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis();
    let filename = format!("RMP_{timestamp}.png");

    crate::file_export::export_bytes(window, &filename, png_bytes).await
}

fn render_png(
    app_handle: tauri::AppHandle,
    svg_string: String,
    scale: f32,
    is_transparent: bool,
    is_system_fonts_only: bool,
) -> Result<Vec<u8>, String> {
    if !scale.is_finite() || scale <= 0.0 {
        return Err("Image scale must be a positive finite number".to_string());
    }
    let font_db_arc = crate::fonts::load_font_db(&app_handle, is_system_fonts_only)?;

    let myriad_pro_query = fontdb::Query {
        families: &[fontdb::Family::Name("Myriad Pro")],
        weight: fontdb::Weight(700),
        stretch: fontdb::Stretch::Normal,
        style: fontdb::Style::Normal,
    };
    let has_myriad = font_db_arc.query(&myriad_pro_query).is_some();
    let transformed_svg = transform_svg(&svg_string, has_myriad);
    drop(svg_string);

    make_image(transformed_svg, font_db_arc, scale / 100f32, is_transparent)
}

fn make_image(
    svg_string: String,
    font_db: Arc<fontdb::Database>,
    scale: f32,
    is_transparent: bool,
) -> Result<Vec<u8>, String> {
    let options = Options::default();
    let font_resolver = FontdbResolver::new(move || font_db);
    let mut resolvers = Resolvers {
        font: &font_resolver,
        ..Resolvers::default()
    };
    // Block local filesystem <image href="..."> resolution; data URLs remain supported.
    resolvers.image_href.resolve_string = Box::new(|_, _, _| None);
    let tree = Tree::from_str(&svg_string, &options, &resolvers)
        .map_err(|error| error.to_string())?;
    drop(svg_string);

    let pixmap_size = tree
        .size()
        .to_int_size()
        .scale_by(scale)
        .ok_or_else(|| "target size is zero".to_string())?;
    #[cfg(target_os = "ios")]
    {
        let total_pixels =
            (pixmap_size.width() as u64).saturating_mul(pixmap_size.height() as u64);
        if total_pixels > MAX_RENDER_PIXELS {
            return Err(format!(
                "Target image size ({}x{}) exceeds the supported limit; try a lower export scale.",
                pixmap_size.width(),
                pixmap_size.height()
            ));
        }
    }
    let mut pixmap = Pixmap::new(pixmap_size.width(), pixmap_size.height())
        .ok_or_else(|| "Failed to create pixel map (zero width/height?)".to_string())?;
    if !is_transparent {
        pixmap.fill(Color::WHITE);
    }
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    drop(tree);
    pixmap.encode_png().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use resvg::{tiny_skia::Pixmap, usvg::fontdb};
    use std::{path::PathBuf, sync::Arc};

    fn bundled_fonts() -> fontdb::Database {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let mut database = fontdb::Database::new();
        database.load_fonts_dir(root.join("fonts"));
        database.load_fonts_dir(root.join("ui/rmp/fonts"));
        assert!(query(&database, fontdb::Family::Name("Vegur")).is_some());
        assert!(query(&database, fontdb::Family::Name("源樣明體")).is_some());
        database
    }

    fn query(database: &fontdb::Database, family: fontdb::Family<'_>) -> Option<fontdb::ID> {
        database.query(&fontdb::Query {
            families: &[family],
            ..fontdb::Query::default()
        })
    }

    fn text_svg(family: Option<&str>, text: &str) -> String {
        let family = family
            .map(|value| format!(" font-family=\"{value}\""))
            .unwrap_or_default();
        format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"500\" height=\"80\">\
             <text x=\"10\" y=\"55\" font-size=\"36\"{family}>{text}</text></svg>"
        )
    }

    fn rendered(database: &fontdb::Database, family: Option<&str>, text: &str) -> Pixmap {
        let png = make_image(
            text_svg(family, text),
            Arc::new(database.clone()),
            1.0,
            true,
        )
        .expect("The SVG should render to PNG");
        let image = Pixmap::decode_png(&png).expect("The exported bytes should be a valid PNG");
        assert_eq!((image.width(), image.height()), (500, 80));
        image
    }

    fn painted_pixels(image: &Pixmap) -> usize {
        image
            .pixels()
            .iter()
            .filter(|pixel| pixel.alpha() != 0)
            .count()
    }

    #[test]
    fn renders_minimal_svg_to_png() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#ff0000"/></svg>"##;
        let png = make_image(
            svg.to_string(),
            Arc::new(fontdb::Database::new()),
            1.0,
            false,
        )
        .expect("should render minimal SVG to PNG");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn configured_bundled_fonts_render_english_and_chinese_text() {
        let mut database = bundled_fonts();
        crate::fonts::configure_generic_families(&mut database).unwrap();
        assert!(query(&database, fontdb::Family::SansSerif).is_some());
        assert!(query(&database, fontdb::Family::Serif).is_some());
        for (family, text) in [
            ("Arial, sans-serif", "Shanghai"),
            ("SimHei, 'STHeiti T0C', 'PingFang SC', sans-serif", "上海"),
        ] {
            assert!(
                painted_pixels(&rendered(&database, Some(family), text)) > 0,
                "The configured fallback should paint {text}"
            );
        }
    }

    #[test]
    fn unknown_and_default_families_use_loaded_fallback() {
        let mut database = bundled_fonts();
        crate::fonts::configure_generic_families(&mut database).unwrap();
        for text in ["Uninstalled font", "中文站名"] {
            assert!(painted_pixels(&rendered(&database, Some("RMT Uninstalled Font"), text)) > 0);
            assert!(painted_pixels(&rendered(&database, None, text)) > 0);
        }
    }

    #[test]
    fn font_with_cmap_but_unsupported_outlines_does_not_block_fallback() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let mut bytes = std::fs::read(root.join("fonts/Vegur-Regular.ttf")).unwrap();
        let count = u16::from_be_bytes([bytes[4], bytes[5]]) as usize;
        let glyph_table = (0..count)
            .map(|index| 12 + index * 16)
            .find(|offset| &bytes[*offset..*offset + 4] == b"glyf")
            .unwrap();
        bytes[glyph_table..glyph_table + 4].copy_from_slice(b"hvgl");
        let mut database = fontdb::Database::new();
        database.load_font_data(bytes);
        database
            .load_font_file(root.join("fonts/GenYoMin-TW-SB.ttf"))
            .unwrap();
        let unsupported = query(&database, fontdb::Family::Name("Vegur")).unwrap();
        crate::fonts::configure_generic_families(&mut database).unwrap();
        assert_eq!(
            painted_pixels(&rendered(&database, Some("Vegur"), "A Metro")),
            0
        );
        crate::fonts::remove_unrenderable_fonts(&mut database);
        crate::fonts::configure_generic_families(&mut database).unwrap();
        assert!(database.face(unsupported).is_none());
        for text in ["A Metro", "上海地铁"] {
            assert!(painted_pixels(&rendered(&database, Some("Vegur"), text)) > 0);
        }
    }

    #[test]
    fn external_filesystem_image_href_is_not_loaded() {
        let database = bundled_fonts();
        let icon = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("icons/icon192.png");
        let svg = format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"64\" height=\"64\">\
             <image href=\"{}\" width=\"64\" height=\"64\"/></svg>",
            icon.display()
        );
        let png = make_image(svg, Arc::new(database), 1.0, true).unwrap();
        let image = Pixmap::decode_png(&png).unwrap();
        assert_eq!(painted_pixels(&image), 0);
    }
}
