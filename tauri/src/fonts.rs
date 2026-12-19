use resvg::usvg::fontdb;
use std::sync::Arc;
use tauri::Manager;

pub(crate) fn load_font_db(
    app_handle: &tauri::AppHandle,
    is_system_fonts_only: bool,
) -> Result<Arc<fontdb::Database>, String> {
    #[cfg(target_os = "ios")]
    {
        cached_font_db(app_handle, is_system_fonts_only)
    }
    #[cfg(not(target_os = "ios"))]
    {
        build_font_db(app_handle, is_system_fonts_only)
    }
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

fn build_font_db(
    app_handle: &tauri::AppHandle,
    is_system_fonts_only: bool,
) -> Result<Arc<fontdb::Database>, String> {
    let mut font_db = fontdb::Database::new();
    #[cfg(target_os = "ios")]
    load_ios_system_fonts(&mut font_db)?;
    #[cfg(not(target_os = "ios"))]
    font_db.load_system_fonts();

    if !is_system_fonts_only {
        // load fonts in case of missing in user system, default choice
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
    let db = build_font_db(app_handle, is_system_fonts_only)?;
    let _ = slot.set(Arc::clone(&db));
    Ok(db)
}

fn has_family(db: &fontdb::Database, family: fontdb::Family<'_>) -> bool {
    db.query(&fontdb::Query {
        families: &[family],
        ..fontdb::Query::default()
    })
    .is_some()
}

#[cfg(any(target_os = "ios", target_os = "macos", test))]
pub(crate) fn remove_unrenderable_fonts(db: &mut fontdb::Database) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use resvg::usvg::fontdb;

    #[test]
    fn empty_font_database_reports_an_error() {
        let mut database = fontdb::Database::new();
        assert!(configure_generic_families(&mut database).is_err());
    }
}
