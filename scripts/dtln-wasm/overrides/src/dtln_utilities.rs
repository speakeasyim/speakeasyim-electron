use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::Mutex;

use crate::dtln_engine::{dtln_create, dtln_denoise, DtlnEngine};

const WASM_AUDIO_BLOCK_SIZE: usize = 512;

#[allow(non_camel_case_types)]
#[repr(C)]
struct audio_buffer {
    data: [f32; WASM_AUDIO_BLOCK_SIZE],
}

static ENGINE_MAP: Lazy<Mutex<HashMap<u32, DtlnEngine>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static AUDIO_BUFFER_MAP: Lazy<Mutex<HashMap<u32, audio_buffer>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static CURRENT_MAP_ID: Lazy<Mutex<u32>> = Lazy::new(|| Mutex::new(1));

pub fn dtln_create_global() -> Option<u32> {
    let engine = dtln_create()?;
    let mut current_id = CURRENT_MAP_ID.lock().ok()?;
    let id = *current_id;
    *current_id = current_id.checked_add(1)?;
    ENGINE_MAP.lock().ok()?.insert(id, engine);
    AUDIO_BUFFER_MAP.lock().ok()?.insert(id, audio_buffer { data: [0.0; WASM_AUDIO_BLOCK_SIZE] });
    Some(id)
}

pub fn dtln_destroy_global(id: u32) -> bool {
    let engine_removed = ENGINE_MAP.lock().ok().and_then(|mut map| map.remove(&id)).is_some();
    let buffer_removed = AUDIO_BUFFER_MAP.lock().ok().and_then(|mut map| map.remove(&id)).is_some();
    engine_removed && buffer_removed
}

pub fn dtln_get_audio_buffer_raw_ptr(id: u32) -> *const f32 {
    AUDIO_BUFFER_MAP
        .lock()
        .ok()
        .and_then(|mut map| map.get_mut(&id).map(|buffer| buffer.data.as_ptr()))
        .unwrap_or(std::ptr::null())
}

pub fn dtln_denoise_global(id: u32) -> bool {
    let Ok(mut engine_map) = ENGINE_MAP.lock() else {
        return false;
    };
    let Some(engine) = engine_map.get_mut(&id) else {
        return false;
    };
    let Ok(mut buffer_map) = AUDIO_BUFFER_MAP.lock() else {
        return false;
    };
    let Some(audio_buffer) = buffer_map.get_mut(&id) else {
        return false;
    };
    let mut output = [0.0; WASM_AUDIO_BLOCK_SIZE];
    if dtln_denoise(engine, &audio_buffer.data, &mut output).is_err() {
        return false;
    }
    audio_buffer.data.copy_from_slice(&output);
    true
}
