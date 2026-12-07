//! Repainting one stretch of a film: the ask, the two paths it can take, and
//! the whole film that comes back.
//!
//! [`repaint`] is the ask and its answer — which card, which stretch, which
//! model, and the candidate filed when the work is done. [`render`] is what
//! this machine does with its renderer: measuring a film by decoding it,
//! cutting a stretch out of one, and splicing a repainted stretch back in.

pub mod render;
pub mod repaint;

pub use repaint::{
    repaint, RepaintContext, Retime, SegmentError, SegmentOutcome, SegmentPath, SegmentPreflight,
    SegmentRepaintRequest, SegmentReport,
};
