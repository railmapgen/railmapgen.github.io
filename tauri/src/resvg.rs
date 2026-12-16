use tauri::Manager;
#[cfg(not(target_os = "ios"))]
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use resvg::{
    tiny_skia::{Color, Pixmap, Transform},
    usvg::{fontdb, Options, Tree},
};
use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::svg_transform::transform_svg;

#[cfg(target_os = "ios")]
const MAX_RENDER_PIXELS: u64 = 64_000_000;
#[cfg(not(target_os = "ios"))]
const MAX_RENDER_PIXELS: u64 = 256_000_000;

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
        #[cfg(target_os = "ios")]
        let _ = crate::apple_export::report_error(&window, error.clone()).await;
        #[cfg(not(target_os = "ios"))]
        window
            .dialog()
            .message(error.clone())
            .title("Export failed")
            .kind(MessageDialogKind::Error)
            .show(|_| {});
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

    #[cfg(target_os = "ios")]
    crate::apple_export::export_bytes(window, &filename, png_bytes).await?;

    #[cfg(not(target_os = "ios"))]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .dialog()
            .file()
            .set_file_name(&filename)
            .set_title("Save PNG")
            .save_file(move |path| {
                let _ = sender.try_send(path);
            });
        if let Some(path) = receiver
            .recv()
            .await
            .ok_or("The file save window closed unexpectedly")?
        {
            let path = path.into_path().map_err(|error| error.to_string())?;
            tauri::async_runtime::spawn_blocking(move || std::fs::write(path, png_bytes))
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| format!("Failed to write PNG file: {error}"))?;
        }
    }
    Ok(())
}

#[cfg(target_os = "ios")]
fn load_ios_system_fonts(db: &mut fontdb::Database) -> Result<(), String> {
    let paths = crate::apple_ios::system_font_paths()?;
    let initial_faces = db.faces().count();
    let mut first_error = None;
    for path in &paths {
        if let Err(error) = db.load_font_file(path) {
            first_error.get_or_insert_with(|| error.to_string());
        }
    }
    if db.faces().count() == initial_faces {
        let detail = first_error
            .map(|error| format!(": {error}"))
            .unwrap_or_default();
        return Err(format!(
            "No iOS system font faces could be loaded from {} CoreText font files{detail}",
            paths.len()
        ));
    }
    Ok(())
}

fn load_font_db(
    app_handle: &tauri::AppHandle,
    is_system_fonts_only: bool,
) -> Result<Arc<fontdb::Database>, String> {
    let mut font_db = fontdb::Database::new();
    #[cfg(target_os = "ios")]
    load_ios_system_fonts(&mut font_db)?;
    #[cfg(not(target_os = "ios"))]
    font_db.load_system_fonts();

    if !is_system_fonts_only {
        let resources_path = app_handle
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        font_db.load_fonts_dir(resources_path.join("fonts"));
    }
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    remove_unrenderable_fonts(&mut font_db);
    configure_generic_families(&mut font_db)?;
    Ok(Arc::new(font_db))
}

#[cfg(target_os = "ios")]
fn cached_font_db(
    app_handle: &tauri::AppHandle,
    is_system_fonts_only: bool,
) -> Result<Arc<fontdb::Database>, String> {
    use std::sync::OnceLock;
    static SYSTEM_ONLY: OnceLock<Arc<fontdb::Database>> = OnceLock::new();
    static WITH_BUNDLED: OnceLock<Arc<fontdb::Database>> = OnceLock::new();
    let slot = if is_system_fonts_only {
        &SYSTEM_ONLY
    } else {
        &WITH_BUNDLED
    };
    if let Some(db) = slot.get() {
        return Ok(Arc::clone(db));
    }
    let db = load_font_db(app_handle, is_system_fonts_only)?;
    let _ = slot.set(Arc::clone(&db));
    Ok(db)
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
    #[cfg(target_os = "ios")]
    let font_db_arc = cached_font_db(&app_handle, is_system_fonts_only)?;
    #[cfg(not(target_os = "ios"))]
    let font_db_arc = load_font_db(&app_handle, is_system_fonts_only)?;

    let myriad_pro_query = fontdb::Query {
        families: &[fontdb::Family::Name("Myriad Pro")],
        ..fontdb::Query::default()
    };
    let has_myriad = font_db_arc.query(&myriad_pro_query).is_some();
    let transformed_svg = transform_svg(&svg_string, has_myriad);
    drop(svg_string);

    make_image(transformed_svg, font_db_arc, scale / 100f32, is_transparent)
}

fn has_family(db: &fontdb::Database, family: fontdb::Family<'_>) -> bool {
    db.query(&fontdb::Query {
        families: &[family],
        ..fontdb::Query::default()
    })
    .is_some()
}

#[cfg(any(target_os = "ios", target_os = "macos", test))]
fn remove_unrenderable_fonts(db: &mut fontdb::Database) {
    // Recent Apple fonts can advertise a full cmap while storing outlines in
    // private tables (e.g. hvgl). Filter out faces whose outlines resvg cannot read.
    let unsupported: Vec<_> = db
        .faces()
        .filter_map(|face| {
            if face
                .families
                .iter()
                .any(|(name, _)| name.contains("LastResort"))
            {
                return Some(face.id);
            }
            let renderable = db
                .with_face_data(face.id, |data, index| {
                    ttf_parser::Face::parse(data, index)
                        .map(|font| {
                            let tables = font.tables();
                            tables.glyf.is_some()
                                || tables.cff.is_some()
                                || tables.cff2.is_some()
                                || tables.svg.is_some()
                                || tables.sbix.is_some()
                                || tables.cbdt.is_some()
                                || tables.colr.is_some()
                        })
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            (!renderable).then_some(face.id)
        })
        .collect();
    for id in unsupported {
        db.remove_face(id);
    }
}

/// Repair generic family mappings when default desktop font names are unavailable.
fn configure_generic_families(db: &mut fontdb::Database) -> Result<(), String> {
    let first_family = db
        .faces()
        .flat_map(|face| face.families.iter())
        .next()
        .map(|(name, _)| name.clone())
        .ok_or("No usable fonts are available for image export")?;
    if !has_family(db, fontdb::Family::SansSerif) {
        let family = [
            "Arial",
            "Helvetica",
            "Helvetica Neue",
            "Inter",
            "Arimo",
            "Vegur",
            "Roboto",
            "M PLUS 2",
            "Taipei Sans TC Beta",
        ]
        .into_iter()
        .find(|name| has_family(db, fontdb::Family::Name(name)))
        .unwrap_or(&first_family);
        db.set_sans_serif_family(family.to_string());
    }
    if !has_family(db, fontdb::Family::Serif) {
        let family = [
            "Times New Roman",
            "Times",
            "源樣明體",
            "GenYoMin TW",
            "Taipei Sans TC Beta",
            "M PLUS 2",
            "Vegur",
            "Roboto",
        ]
        .into_iter()
        .find(|name| has_family(db, fontdb::Family::Name(name)))
        .unwrap_or(&first_family);
        db.set_serif_family(family.to_string());
    }
    Ok(())
}

fn make_image(
    svg_string: String,
    font_db: Arc<fontdb::Database>,
    scale: f32,
    is_transparent: bool,
) -> Result<Vec<u8>, String> {
    let mut options = Options {
        fontdb: font_db,
        ..Options::default()
    };
    options.image_href_resolver.resolve_string = Box::new(|_, _| None);
    let tree = Tree::from_str(&svg_string, &options).map_err(|error| error.to_string())?;
    drop(svg_string);
    let pixmap_size = tree
        .size()
        .to_int_size()
        .scale_by(scale)
        .ok_or_else(|| "target size is zero".to_string())?;
    let total_pixels = (pixmap_size.width() as u64).saturating_mul(pixmap_size.height() as u64);
    if total_pixels > MAX_RENDER_PIXELS {
        return Err(format!(
            "Target image size ({}x{}) exceeds the supported limit; try a lower export scale.",
            pixmap_size.width(),
            pixmap_size.height()
        ));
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
    fn configured_bundled_fonts_render_english_and_chinese_text() {
        let mut database = bundled_fonts();
        configure_generic_families(&mut database).unwrap();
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
        configure_generic_families(&mut database).unwrap();
        for text in ["Uninstalled font", "中文站名"] {
            assert!(painted_pixels(&rendered(&database, Some("RMT Uninstalled Font"), text)) > 0);
            assert!(painted_pixels(&rendered(&database, None, text)) > 0);
        }
    }

    #[test]
    fn empty_font_database_reports_an_error() {
        let mut database = fontdb::Database::new();
        assert!(configure_generic_families(&mut database).is_err());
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
        configure_generic_families(&mut database).unwrap();
        assert_eq!(
            painted_pixels(&rendered(&database, Some("Vegur"), "A Metro")),
            0
        );
        remove_unrenderable_fonts(&mut database);
        configure_generic_families(&mut database).unwrap();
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
