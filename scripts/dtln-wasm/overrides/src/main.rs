mod constants;
mod dtln_engine;
mod dtln_utilities;
mod tflite;

use dtln_utilities::{
    dtln_create_global,
    dtln_denoise_global,
    dtln_destroy_global,
    dtln_get_audio_buffer_raw_ptr,
};

fn main() {}

#[no_mangle]
extern "C" fn dtln_create_wasm() -> u32 {
    dtln_create_global().unwrap_or(0)
}

#[no_mangle]
extern "C" fn dtln_get_audio_buffer(id: u32) -> *const f32 {
    dtln_get_audio_buffer_raw_ptr(id)
}

#[no_mangle]
extern "C" fn dtln_denoise_wasm(id: u32) -> i32 {
    if dtln_denoise_global(id) { 0 } else { 1 }
}

#[no_mangle]
extern "C" fn dtln_destroy_wasm(id: u32) -> i32 {
    if dtln_destroy_global(id) { 0 } else { 1 }
}
