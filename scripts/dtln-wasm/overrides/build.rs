use std::{env, fs};

fn main() {
    if env::var("TARGET").as_deref() != Ok("wasm32-unknown-emscripten") {
        return;
    }

    let root_dir = env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is unavailable");
    let library_dir = format!("{}/tflite/lib-rebuilt", root_dir);
    println!("cargo:rustc-link-search=native={}", library_dir);
    for entry in fs::read_dir(&library_dir).expect("TensorFlow Lite library directory is unavailable") {
        let path = entry.expect("TensorFlow Lite library entry is unreadable").path();
        if path.extension().is_some_and(|extension| extension == "a") {
            let file_stem = path.file_stem().expect("TensorFlow Lite archive has no file stem").to_string_lossy();
            if let Some(library_name) = file_stem.strip_prefix("lib") {
                println!("cargo:rustc-link-lib=dylib={}", library_name);
            }
        }
    }
}
