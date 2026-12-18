use tauri::Manager;

use resvg::{
    tiny_skia::{Color, Pixmap, Transform},
    usvg::{fontdb, FontdbResolver, Options, Resolvers, Tree},
};
use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::svg_transform::transform_svg;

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
    let mut font_db_arc = Arc::new(fontdb::Database::new());
    let font_db = Arc::make_mut(&mut font_db_arc);

    // always load system fonts to match the browser behavior
    font_db.load_system_fonts();

    if !is_system_fonts_only {
        // load fonts in case of missing in user system, default choice
        let resources_path = app_handle
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        let fonts_path = resources_path.join("fonts");
        font_db.load_fonts_dir(&fonts_path);
    }

    let myriad_pro_query = fontdb::Query {
        families: &[fontdb::Family::Name("Myriad Pro")],
        weight: fontdb::Weight(700),
        stretch: fontdb::Stretch::Normal,
        style: fontdb::Style::Normal,
    };
    let has_myriad = font_db.query(&myriad_pro_query).is_some();
    let transformed_svg = transform_svg(&svg_string, has_myriad);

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
    let resolvers = Resolvers {
        font: &font_resolver,
        ..Resolvers::default()
    };

    // Parse the XML string into a usvg Tree structure.
    let tree = Tree::from_str(&svg_string, &options, &resolvers).map_err(|e| e.to_string())?;

    // Calculate the pixel size based on the SVG's size information.
    let pixmap_size = tree
        .size()
        .to_int_size()
        .scale_by(scale)
        .ok_or_else(|| "target size is zero".to_string())?;
    let mut pixmap = Pixmap::new(pixmap_size.width(), pixmap_size.height())
        .ok_or_else(|| "Failed to create pixel map (zero width/height?)".to_string())?;

    // Fill the pixel map with a white background if needed.
    if !is_transparent {
        pixmap.fill(Color::WHITE);
    }

    // Render the usvg Tree onto the pixel map.
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );

    // Encode the pixel map into PNG bytes.
    pixmap.encode_png().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
