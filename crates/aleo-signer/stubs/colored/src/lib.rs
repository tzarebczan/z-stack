//! What snarkVM 5.1.0 calls of the `colored` crate, without colours. Written from those calls.

pub trait Colorize: Sized + ToString {
    fn bold(self) -> String {
        self.to_string()
    }

    fn dimmed(self) -> String {
        self.to_string()
    }
}

impl Colorize for String {}
impl Colorize for &str {}
