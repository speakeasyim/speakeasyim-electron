use anyhow::Result;
use libc::c_void;

#[repr(C)]
pub struct TfLiteDelegate {
    _private: [u8; 0],
}

#[repr(C)]
pub struct TfLiteInterpreter {
    _private: [u8; 0],
}

#[repr(C)]
pub struct TfLiteInterpreterOptions {
    _private: [u8; 0],
}

#[repr(C)]
pub struct TfLiteModel {
    _private: [u8; 0],
}

#[repr(C)]
pub struct TfLiteTensor {
    _private: [u8; 0],
}

#[derive(Copy, Clone)]
#[repr(transparent)]
pub struct TfLiteStatus(pub libc::c_int);

unsafe extern "C" {
    pub fn TfLiteModelCreate(model_data: *const u8, model_size: usize) -> *mut TfLiteModel;
    pub fn TfLiteModelDelete(model: *const TfLiteModel);
    pub fn TfLiteInterpreterOptionsSetNumThreads(options: *mut TfLiteInterpreterOptions, num_threads: i32);
    pub fn TfLiteInterpreterOptionsCreate() -> *mut TfLiteInterpreterOptions;
    pub fn TfLiteInterpreterOptionsDelete(interpreter: *mut TfLiteInterpreterOptions);
    pub fn TfLiteInterpreterOptionsAddDelegate(options: *mut TfLiteInterpreterOptions, delegate: *mut TfLiteDelegate);
    pub fn TfLiteXNNPackDelegateCreate(options: *const c_void) -> *mut TfLiteDelegate;
    pub fn TfLiteXNNPackDelegateDelete(delegate: *mut TfLiteDelegate);
    pub fn TfLiteInterpreterCreate(model: *const TfLiteModel, options: *const TfLiteInterpreterOptions) -> *mut TfLiteInterpreter;
    pub fn TfLiteInterpreterDelete(interpreter: *mut TfLiteInterpreter);
    pub fn TfLiteInterpreterAllocateTensors(interpreter: *mut TfLiteInterpreter) -> TfLiteStatus;
    pub fn TfLiteInterpreterGetInputTensor(interpreter: *const TfLiteInterpreter, input_index: i32) -> *mut TfLiteTensor;
    pub fn TfLiteInterpreterInvoke(interpreter: *mut TfLiteInterpreter) -> TfLiteStatus;
    pub fn TfLiteInterpreterGetOutputTensor(interpreter: *const TfLiteInterpreter, output_index: i32) -> *const TfLiteTensor;
    pub fn TfLiteTensorData(tensor: *const TfLiteTensor) -> *mut u8;
}

impl TfLiteStatus {
    pub fn to_result(self) -> Result<()> {
        match self.0 {
            0 => Ok(()),
            _ => Err(anyhow::anyhow!("TfLiteStatus {}", self.0)),
        }
    }
}
