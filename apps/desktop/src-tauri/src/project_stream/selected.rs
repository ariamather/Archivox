use super::{
    lowercase_hex, Instant, ProjectStreams, Reader, Registry, Result, StreamError, Weak,
    HANDLE_CHARS,
};
use std::sync::{Arc, Mutex};

/// A native borrow of a dialog-selected file in the current main document.
/// The slot owns the descriptor, so staging cannot keep a closed or
/// expired file open.
#[derive(Clone)]
pub(crate) struct SelectedReader {
    registry: Weak<Mutex<Registry>>,
    generation: u64,
    handle: String,
    reader: Weak<Reader>,
}

impl ProjectStreams {
    pub(crate) fn selected_reader(&self, handle: &str) -> std::result::Result<SelectedReader, String> {
        self.select(handle).map_err(StreamError::message)
    }

    fn select(&self, handle: &str) -> Result<SelectedReader> {
        if !lowercase_hex(handle, HANDLE_CHARS) {
            return Err(StreamError::Stale);
        }
        let now = Instant::now();
        self.expire(now)?;
        let registry = self.lock()?;
        let slot = registry.slots.get(handle).filter(|slot| slot.expires > Instant::now())
            .ok_or(StreamError::Stale)?;
        let reader = slot.reader.as_ref().ok_or(StreamError::Kind)?;
        Ok(SelectedReader {
            registry: Arc::downgrade(&self.0),
            generation: registry.generation,
            handle: handle.to_owned(),
            reader: reader.clone(),
        })
    }
}

impl SelectedReader {
    fn exact_slot<'a>(&self, registry: &'a mut Registry) -> Option<&'a mut super::Slot> {
        if registry.closed || registry.generation != self.generation {
            return None;
        }
        registry.slots.get_mut(&self.handle)
            .filter(|slot| slot.reader.as_ref().is_some_and(|reader| reader.ptr_eq(&self.reader)))
    }

    fn live_slot<'a>(&self, registry: &'a mut Registry) -> Result<&'a mut super::Slot> {
        self.exact_slot(registry).filter(|slot| slot.expires > Instant::now())
            .ok_or(StreamError::Stale)
    }

    fn live_streams(&self) -> Result<ProjectStreams> {
        self.registry.upgrade().map(ProjectStreams).ok_or(StreamError::Stale)
    }

    pub(crate) fn recheck(&self) -> std::result::Result<(), String> {
        self.with_current(|| Ok(()))
    }

    pub(crate) fn with_current<T>(
        &self,
        action: impl FnOnce() -> std::result::Result<T, String>,
    ) -> std::result::Result<T, String> {
        let streams = self.live_streams().map_err(StreamError::message)?;
        let mut registry = streams.lock().map_err(StreamError::message)?;
        self.live_slot(&mut registry).map_err(StreamError::message)?;
        let reader = self.reader.upgrade().ok_or_else(|| StreamError::Stale.message())?;
        if let Err(error) = reader.check() {
            if error.invalidates_handle() {
                registry.slots.remove(&self.handle);
            }
            return Err(error.message());
        }
        self.live_slot(&mut registry).map_err(StreamError::message)?;
        // Hold the registry lock through publication, as the stream writer does.
        // Close, expiry and main-document reset share this fence.
        let result = action();
        drop(registry);
        result
    }


}

