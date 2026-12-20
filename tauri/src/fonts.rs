use resvg::usvg::fontdb;
use std::sync::Arc;
use tauri::Manager;

// Desktop keeps loading system fonts so users with locally installed commercial fonts
// (Myriad Pro, a-otf-ud-shin-go-pr6n, Johnston) get exports matching browser/WebView preview.
// iOS loads bundled `resources/fonts` only: iOS WKWebView never exposes user-installed fonts
// and sandboxed apps cannot read third-party font files directly, while RMP already bundles
// RMG Sans and all fallback fonts. Skipping CoreText enumeration avoids loading hundreds of
// iOS system fonts and filtering Apple's private outline tables (e.g. hvgl) with ttf-parser.
pub(crate) fn load_font_db(
    app_handle: &tauri::AppHandle,
    #[cfg_attr(target_os = "ios", allow(unused_variables))] is_system_fonts_only: bool,
) -> Result<Arc<fontdb::Database>, String> {
    #[cfg(target_os = "ios")]
    {
        cached_ios_font_db(app_handle)
    }
    #[cfg(not(target_os = "ios"))]
    {
        build_desktop_font_db(app_handle, is_system_fonts_only)
    }
}

#[cfg(target_os = "ios")]
fn cached_ios_font_db(app_handle: &tauri::AppHandle) -> Result<Arc<fontdb::Database>, String> {
    use std::sync::OnceLock;

    static BUNDLED_FONTS: OnceLock<Arc<fontdb::Database>> = OnceLock::new();
    if let Some(db) = BUNDLED_FONTS.get() {
        return Ok(Arc::clone(db));
    }
    let db = build_ios_font_db(app_handle)?;
    let _ = BUNDLED_FONTS.set(Arc::clone(&db));
    Ok(db)
}

#[cfg(target_os = "ios")]
fn build_ios_font_db(app_handle: &tauri::AppHandle) -> Result<Arc<fontdb::Database>, String> {
    let mut font_db = fontdb::Database::new();
    let resources_path = app_handle
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?;
    font_db.load_fonts_dir(resources_path.join("fonts"));
    configure_generic_families(&mut font_db)?;
    Ok(Arc::new(font_db))
}

#[cfg(not(target_os = "ios"))]
fn build_desktop_font_db(
    app_handle: &tauri::AppHandle,
    is_system_fonts_only: bool,
) -> Result<Arc<fontdb::Database>, String> {
    let mut font_db = fontdb::Database::new();
    font_db.load_system_fonts();

    if !is_system_fonts_only {
        // load fonts in case of missing in user system, default choice
        let resources_path = app_handle
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        font_db.load_fonts_dir(resources_path.join("fonts"));
    }
    configure_generic_families(&mut font_db)?;
    Ok(Arc::new(font_db))
}

fn has_family(db: &fontdb::Database, family: fontdb::Family<'_>) -> bool {
    db.query(&fontdb::Query {
        families: &[family],
        ..fontdb::Query::default()
    })
    .is_some()
}

/// Repair generic family mappings when default desktop font names are unavailable.
pub(crate) fn configure_generic_families(db: &mut fontdb::Database) -> Result<(), String> {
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
            "RMG Sans",
            "Vegur",
            "Roboto",
            "M PLUS 2",
            "Taipei Sans TC Beta",
            "Noto Sans CJK SC",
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
            "Noto Sans CJK SC",
            "Taipei Sans TC Beta",
            "M PLUS 2",
            "Vegur",
            "Roboto",
            "RMG Sans",
        ]
        .into_iter()
        .find(|name| has_family(db, fontdb::Family::Name(name)))
        .unwrap_or(&first_family);
        db.set_serif_family(family.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use resvg::usvg::fontdb;
    use std::path::PathBuf;

    #[test]
    fn empty_font_database_reports_an_error() {
        let mut database = fontdb::Database::new();
        assert!(configure_generic_families(&mut database).is_err());
    }

    #[test]
    fn bundled_fonts_configure_rmg_sans_and_gen_yo_min_as_generic_families() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let mut database = fontdb::Database::new();
        database.load_fonts_dir(root.join("fonts"));
        configure_generic_families(&mut database).unwrap();

        let sans = database
            .query(&fontdb::Query {
                families: &[fontdb::Family::SansSerif],
                ..fontdb::Query::default()
            })
            .and_then(|id| database.face(id))
            .expect("SansSerif should resolve to a bundled face");
        assert!(sans.families.iter().any(|(name, _)| name == "RMG Sans"));

        let serif = database
            .query(&fontdb::Query {
                families: &[fontdb::Family::Serif],
                ..fontdb::Query::default()
            })
            .and_then(|id| database.face(id))
            .expect("Serif should resolve to a bundled face");
        assert!(serif.families.iter().any(|(name, _)| name == "源樣明體"));
    }
}
