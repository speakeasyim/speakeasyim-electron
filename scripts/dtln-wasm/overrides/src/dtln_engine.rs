use std::{ptr, slice, sync::Arc};

use anyhow::{anyhow, Result};
use num::Complex;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};

use crate::constants::*;
use crate::tflite::*;

pub struct DtlnEngine {
    model1: *const TfLiteModel,
    interpreter1: *mut TfLiteInterpreter,
    delegate1: *mut TfLiteDelegate,
    model2: *const TfLiteModel,
    interpreter2: *mut TfLiteInterpreter,
    delegate2: *mut TfLiteDelegate,
    inputs1: [*mut TfLiteTensor; 2],
    outputs1: [*const TfLiteTensor; 2],
    inputs2: [*mut TfLiteTensor; 2],
    outputs2: [*const TfLiteTensor; 2],
    forward_fft: Arc<dyn RealToComplex<f32>>,
    inverse_fft: Arc<dyn ComplexToReal<f32>>,
    fft_input: Vec<f32>,
    fft_spectrum: Vec<Complex<f32>>,
    ifft_output: Vec<f32>,
    magnitudes: [f32; DTLN_FFT_OUT_SIZE],
    estimated_block: [f32; DTLN_BLOCK_LEN],
    in_buffer: [f32; DTLN_BLOCK_LEN],
    out_buffer: [f32; DTLN_BLOCK_LEN],
    states1: [f32; DTLN_BLOCK_LEN],
    states2: [f32; DTLN_BLOCK_LEN],
}

unsafe impl Send for DtlnEngine {}

unsafe fn create_interpreter(
    model: *const TfLiteModel,
    delegate: *mut TfLiteDelegate,
) -> Option<*mut TfLiteInterpreter> {
    let options = TfLiteInterpreterOptionsCreate();
    if options.is_null() {
        return None;
    }
    TfLiteInterpreterOptionsSetNumThreads(options, 1);
    TfLiteInterpreterOptionsAddDelegate(options, delegate);
    let interpreter = TfLiteInterpreterCreate(model, options);
    TfLiteInterpreterOptionsDelete(options);
    if interpreter.is_null() {
        return None;
    }
    if TfLiteInterpreterAllocateTensors(interpreter).to_result().is_err() {
        TfLiteInterpreterDelete(interpreter);
        return None;
    }
    Some(interpreter)
}

impl DtlnEngine {
    pub fn new() -> Option<Self> {
        let model1_data = include_bytes!("../model/model_quant_1.tflite");
        let model2_data = include_bytes!("../model/model_quant_2.tflite");
        let model1 = unsafe { TfLiteModelCreate(model1_data.as_ptr(), model1_data.len()) };
        if model1.is_null() {
            return None;
        }
        let model2 = unsafe { TfLiteModelCreate(model2_data.as_ptr(), model2_data.len()) };
        if model2.is_null() {
            unsafe { TfLiteModelDelete(model1) };
            return None;
        }

        let delegate1 = unsafe { TfLiteXNNPackDelegateCreate(ptr::null()) };
        if delegate1.is_null() {
            unsafe {
                TfLiteModelDelete(model1);
                TfLiteModelDelete(model2);
            }
            return None;
        }
        let delegate2 = unsafe { TfLiteXNNPackDelegateCreate(ptr::null()) };
        if delegate2.is_null() {
            unsafe {
                TfLiteXNNPackDelegateDelete(delegate1);
                TfLiteModelDelete(model1);
                TfLiteModelDelete(model2);
            }
            return None;
        }

        let interpreter1 = unsafe { create_interpreter(model1, delegate1) };
        let Some(interpreter1) = interpreter1 else {
            unsafe {
                TfLiteXNNPackDelegateDelete(delegate1);
                TfLiteXNNPackDelegateDelete(delegate2);
                TfLiteModelDelete(model1);
                TfLiteModelDelete(model2);
            }
            return None;
        };
        let interpreter2 = unsafe { create_interpreter(model2, delegate2) };
        let Some(interpreter2) = interpreter2 else {
            unsafe {
                TfLiteInterpreterDelete(interpreter1);
                TfLiteXNNPackDelegateDelete(delegate1);
                TfLiteXNNPackDelegateDelete(delegate2);
                TfLiteModelDelete(model1);
                TfLiteModelDelete(model2);
            }
            return None;
        };

        let inputs1 = unsafe {
            [
                TfLiteInterpreterGetInputTensor(interpreter1, 0),
                TfLiteInterpreterGetInputTensor(interpreter1, 1),
            ]
        };
        let outputs1 = unsafe {
            [
                TfLiteInterpreterGetOutputTensor(interpreter1, 0),
                TfLiteInterpreterGetOutputTensor(interpreter1, 1),
            ]
        };
        let inputs2 = unsafe {
            [
                TfLiteInterpreterGetInputTensor(interpreter2, 0),
                TfLiteInterpreterGetInputTensor(interpreter2, 1),
            ]
        };
        let outputs2 = unsafe {
            [
                TfLiteInterpreterGetOutputTensor(interpreter2, 0),
                TfLiteInterpreterGetOutputTensor(interpreter2, 1),
            ]
        };
        if inputs1.iter().any(|tensor| tensor.is_null())
            || outputs1.iter().any(|tensor| tensor.is_null())
            || inputs2.iter().any(|tensor| tensor.is_null())
            || outputs2.iter().any(|tensor| tensor.is_null())
        {
            unsafe {
                TfLiteInterpreterDelete(interpreter1);
                TfLiteInterpreterDelete(interpreter2);
                TfLiteXNNPackDelegateDelete(delegate1);
                TfLiteXNNPackDelegateDelete(delegate2);
                TfLiteModelDelete(model1);
                TfLiteModelDelete(model2);
            }
            return None;
        }

        let mut planner = RealFftPlanner::<f32>::new();
        let forward_fft = planner.plan_fft_forward(DTLN_BLOCK_LEN);
        let inverse_fft = planner.plan_fft_inverse(DTLN_BLOCK_LEN);
        let fft_input = forward_fft.make_input_vec();
        let fft_spectrum = forward_fft.make_output_vec();
        let ifft_output = inverse_fft.make_output_vec();

        Some(Self {
            model1,
            interpreter1,
            delegate1,
            model2,
            interpreter2,
            delegate2,
            inputs1,
            outputs1,
            inputs2,
            outputs2,
            forward_fft,
            inverse_fft,
            fft_input,
            fft_spectrum,
            ifft_output,
            magnitudes: [0.0; DTLN_FFT_OUT_SIZE],
            estimated_block: [0.0; DTLN_BLOCK_LEN],
            in_buffer: [0.0; DTLN_BLOCK_LEN],
            out_buffer: [0.0; DTLN_BLOCK_LEN],
            states1: [0.0; DTLN_BLOCK_LEN],
            states2: [0.0; DTLN_BLOCK_LEN],
        })
    }

    pub fn denoise(&mut self, samples: &[f32], output: &mut [f32]) -> Result<()> {
        if output.len() < samples.len() {
            return Err(anyhow!("output buffer is smaller than input"));
        }
        if samples.len() % DTLN_BLOCK_SHIFT != 0 {
            return Err(anyhow!("input length is not aligned to the DTLN block shift"));
        }
        for index in 0..samples.len() / DTLN_BLOCK_SHIFT {
            self.in_buffer.copy_within(DTLN_BLOCK_SHIFT.., 0);
            self.in_buffer[(DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT)..]
                .copy_from_slice(&samples[index * DTLN_BLOCK_SHIFT..(index + 1) * DTLN_BLOCK_SHIFT]);
            self.infer()?;
            output[index * DTLN_BLOCK_SHIFT..(index + 1) * DTLN_BLOCK_SHIFT]
                .copy_from_slice(&self.out_buffer[..DTLN_BLOCK_SHIFT]);
        }
        Ok(())
    }

    fn infer(&mut self) -> Result<()> {
        self.fft_input.copy_from_slice(&self.in_buffer);
        self.forward_fft
            .process(&mut self.fft_input, &mut self.fft_spectrum)
            .map_err(|error| anyhow!("forward FFT failed: {error}"))?;
        for index in 0..DTLN_FFT_OUT_SIZE {
            self.magnitudes[index] = self.fft_spectrum[index].norm();
        }

        unsafe {
            ptr::copy_nonoverlapping(
                self.magnitudes.as_ptr(),
                TfLiteTensorData(self.inputs1[0]) as *mut f32,
                DTLN_FFT_OUT_SIZE,
            );
            ptr::copy_nonoverlapping(
                self.states1.as_ptr(),
                TfLiteTensorData(self.inputs1[1]) as *mut f32,
                DTLN_BLOCK_LEN,
            );
            TfLiteInterpreterInvoke(self.interpreter1).to_result()?;
        }

        let mask = unsafe {
            slice::from_raw_parts(
                TfLiteTensorData(self.outputs1[0] as *mut TfLiteTensor) as *const f32,
                DTLN_FFT_OUT_SIZE,
            )
        };
        unsafe {
            ptr::copy_nonoverlapping(
                TfLiteTensorData(self.outputs1[1] as *mut TfLiteTensor) as *const f32,
                self.states1.as_mut_ptr(),
                DTLN_BLOCK_LEN,
            );
        }
        for (index, value) in mask.iter().enumerate().take(DTLN_FFT_OUT_SIZE - 1).skip(1) {
            self.fft_spectrum[index] *= *value;
        }
        self.fft_spectrum[0] = Complex::new(self.magnitudes[0] * mask[0], 0.0);
        self.fft_spectrum[DTLN_FFT_OUT_SIZE - 1] = Complex::new(
            self.magnitudes[DTLN_FFT_OUT_SIZE - 1] * mask[DTLN_FFT_OUT_SIZE - 1],
            0.0,
        );

        self.inverse_fft
            .process(&mut self.fft_spectrum, &mut self.ifft_output)
            .map_err(|error| anyhow!("inverse FFT failed: {error}"))?;
        for index in 0..DTLN_BLOCK_LEN {
            self.estimated_block[index] = self.ifft_output[index] / DTLN_BLOCK_LEN as f32;
        }

        unsafe {
            ptr::copy_nonoverlapping(
                self.estimated_block.as_ptr(),
                TfLiteTensorData(self.inputs2[0]) as *mut f32,
                DTLN_BLOCK_LEN,
            );
            ptr::copy_nonoverlapping(
                self.states2.as_ptr(),
                TfLiteTensorData(self.inputs2[1]) as *mut f32,
                DTLN_BLOCK_LEN,
            );
            TfLiteInterpreterInvoke(self.interpreter2).to_result()?;
        }

        let output_block = unsafe {
            slice::from_raw_parts(
                TfLiteTensorData(self.outputs2[0] as *mut TfLiteTensor) as *const f32,
                DTLN_BLOCK_LEN,
            )
        };
        unsafe {
            ptr::copy_nonoverlapping(
                TfLiteTensorData(self.outputs2[1] as *mut TfLiteTensor) as *const f32,
                self.states2.as_mut_ptr(),
                DTLN_BLOCK_LEN,
            );
        }
        self.out_buffer.copy_within(DTLN_BLOCK_SHIFT.., 0);
        self.out_buffer[(DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT)..].fill(0.0);
        for (index, value) in output_block.iter().enumerate() {
            self.out_buffer[index] += value;
        }
        Ok(())
    }
}

impl Drop for DtlnEngine {
    fn drop(&mut self) {
        unsafe {
            TfLiteInterpreterDelete(self.interpreter1);
            TfLiteInterpreterDelete(self.interpreter2);
            TfLiteXNNPackDelegateDelete(self.delegate1);
            TfLiteXNNPackDelegateDelete(self.delegate2);
            TfLiteModelDelete(self.model1);
            TfLiteModelDelete(self.model2);
        }
    }
}

pub fn dtln_create() -> Option<DtlnEngine> {
    DtlnEngine::new()
}

pub fn dtln_denoise(engine: &mut DtlnEngine, samples: &[f32], output: &mut [f32]) -> Result<()> {
    engine.denoise(samples, output)
}
