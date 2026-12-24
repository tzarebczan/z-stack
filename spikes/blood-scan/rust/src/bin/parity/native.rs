use std::{fs, hint::black_box, path::Path, ptr, time::Instant};

use scan_parity::{
    KEY_LEN, MALFORMED, OUTPUT_LEN, RESULT_LEN,
    fixture::{Fixture, Mix, build},
    rust_scan,
};

type Scan = unsafe extern "C" fn(u32, *const u8, usize, *const u8, usize, *mut u8, usize) -> u32;

/// What the buffer for the results holds before a scan.
const UNTOUCHED: u8 = 0xaa;

/// The Blood library. It stays loaded for as long as the process runs.
struct Blood {
    scan: libloading::Symbol<'static, Scan>,
    last_trap: Option<libloading::Symbol<'static, unsafe extern "C" fn() -> i32>>,
}

impl Blood {
    fn open(path: &str) -> Self {
        let library: &'static libloading::Library = Box::leak(Box::new(
            unsafe { libloading::Library::new(path) }.expect("load the Blood library"),
        ));
        Self {
            scan: unsafe { library.get(b"blood_scan") }.expect("blood_scan"),
            last_trap: unsafe { library.get(b"blood_last_trap_code") }.ok(),
        }
    }

    fn scan(&self, fixture: &Fixture, results: &mut [u8]) -> u32 {
        let found = call(*self.scan, fixture, results);
        // A trap returns zero, which would otherwise read as "nothing found".
        if let Some(last_trap) = &self.last_trap {
            assert_eq!(unsafe { last_trap() }, 0, "the Blood library trapped");
        }
        found
    }
}

/// Calls either side as C would, with null for what is empty.
fn call(scan: Scan, fixture: &Fixture, results: &mut [u8]) -> u32 {
    let pointer = |bytes: &[u8]| match bytes {
        [] => ptr::null(),
        _ => bytes.as_ptr(),
    };
    let target = match results {
        [] => ptr::null_mut(),
        _ => results.as_mut_ptr(),
    };
    unsafe {
        scan(
            fixture.pool,
            pointer(&fixture.keys),
            fixture.keys.len(),
            pointer(&fixture.outputs),
            fixture.outputs.len(),
            target,
            results.len(),
        )
    }
}

/// What Rust returns for a fixture, and what it leaves in the buffer.
fn expected(fixture: &Fixture) -> (u32, Vec<u8>) {
    let mut results = vec![UNTOUCHED; fixture.results_len];
    let found = call(rust_scan, fixture, &mut results);
    (found, results)
}

pub fn main() {
    #[cfg(all(feature = "asm", target_arch = "x86_64"))]
    assert!(
        std::arch::is_x86_feature_detected!("adx"),
        "the assembly field needs a processor with ADX"
    );
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["check", library, from, to] => check(
            &Blood::open(library),
            from.parse().unwrap()..to.parse().unwrap(),
        ),
        ["bench", library] => bench(&Blood::open(library)),
        ["dump", dir] => dump(Path::new(dir)),
        _ => {
            eprintln!("usage: parity check LIB FROM TO | bench LIB | dump DIR");
            std::process::exit(2);
        }
    }
}

/// Every fixture of a seed, for both pools, with a name for each.
fn fixtures(seed: u64) -> Vec<(String, Fixture)> {
    let mut all = Vec::new();
    for pool in [2, 3] {
        // From batches below every threshold in either implementation to batches above them all.
        // Some hostile outputs hold no point, so only the others meet the thresholds exactly. A wrong
        // multiple only shows where the output is ours.
        for (accounts, count, mix) in [
            (1, 0, Mix::Hostile),
            (1, 1, Mix::OursEvery(1)),
            (1, 2, Mix::OursEvery(1)),
            (1, 7, Mix::OursEvery(2)),
            (2, 7, Mix::Hostile),
            (1, 16, Mix::OursEvery(1)),
            (1, 24, Mix::OursEvery(1)),
            (1, 31, Mix::OursEvery(1)),
            (1, 32, Mix::OursEvery(1)),
            (1, 33, Mix::OursEvery(1)),
            (3, 90, Mix::Hostile),
            (1, 256, Mix::OursAt(&[0, 255])),
            (1, 257, Mix::OursAt(&[0, 255, 256])),
            (1, 600, Mix::OursAt(&[255, 256, 257, 511, 512, 513, 599])),
            (1, 300, Mix::Hostile),
        ] {
            let name = format!("seed {seed} pool {pool} count {count} {mix:?}");
            let fixture = build(seed * 1000 + count as u64, pool, accounts, count, mix);
            all.push((name, fixture));
        }
        for (name, keys) in [("no key", 0), ("one key", 1), ("255 keys", 255)] {
            let mut fixture = build(seed, pool, 2, 4, Mix::OursEvery(1));
            // Only the last key opens the first output, or none does.
            let recipient = fixture.recipients[0].unwrap();
            let other = (recipient + 1) % 4;
            let key = |number| &fixture.keys[number * KEY_LEN..][..KEY_LEN];
            fixture.keys = match keys {
                0 => vec![],
                _ => [&key(other).repeat(keys - 1), key(recipient)].concat(),
            };
            assert_eq!(usize::from(expected(&fixture).1[0]), keys, "{name}");
            all.push((format!("seed {seed} pool {pool} {name}"), fixture));
        }
    }
    all
}

fn check(blood: &Blood, seeds: std::ops::Range<u64>) {
    let (mut outputs, mut found) = (0, 0);
    let malformed = malformed();
    for (name, fixture) in seeds.clone().flat_map(fixtures).chain(malformed) {
        let (n, wanted) = expected(&fixture);
        let mut results = vec![UNTOUCHED; fixture.results_len];
        let m = blood.scan(&fixture, &mut results);
        for (i, (a, b)) in wanted
            .chunks(RESULT_LEN)
            .zip(results.chunks(RESULT_LEN))
            .enumerate()
        {
            assert_eq!(a, b, "{name}: output {i} (kind {})", i % 30);
        }
        assert_eq!(n, m, "{name}: number found");
        if n != MALFORMED {
            outputs += fixture.outputs.len() / OUTPUT_LEN;
            found += n;
        }
    }
    println!(
        "identical: {outputs} outputs from seeds {seeds:?}, {found} of them payments to our keys"
    );
}

/// Arguments that both must refuse, without touching the results.
fn malformed() -> Vec<(String, Fixture)> {
    let good = build(1, 2, 1, 2, Mix::Strangers);
    type Spoil = fn(&mut Fixture);
    let cases: [(&str, Spoil); 12] = [
        ("unknown pool", |f| f.pool = 4),
        ("short key", |f| f.keys.truncate(127)),
        ("short output", |f| f.outputs.truncate(OUTPUT_LEN * 2 - 1)),
        ("short results", |f| f.results_len -= 1),
        ("too few results", |f| f.results_len -= RESULT_LEN),
        ("too many results", |f| f.results_len += RESULT_LEN),
        ("no results", |f| f.results_len = 0),
        ("key of zero", |f| f.keys[32..64].fill(0)),
        ("key not canonical", |f| f.keys[96..].fill(0xff)),
        ("too many keys", |f| f.keys = f.keys[..64].repeat(256)),
        ("nullifier not canonical", |f| f.outputs[..32].fill(0xff)),
        ("commitment not canonical", |f| {
            f.outputs[OUTPUT_LEN + 32..OUTPUT_LEN + 64].fill(0xff)
        }),
    ];
    cases
        .into_iter()
        .map(|(name, spoil)| {
            let mut fixture = good.clone();
            spoil(&mut fixture);
            let (found, results) = expected(&fixture);
            assert_eq!(found, MALFORMED, "Rust: {name}");
            assert!(results.iter().all(|&b| b == UNTOUCHED), "Rust: {name}");
            (name.to_owned(), fixture)
        })
        .collect()
}

/// The benchmark cases: name, outputs, mix. All with one account, so two keys, and in Ironwood. Where
/// there are payments to us, both keys get one.
/// z-engine scans each transaction by itself, except where it calls `scan_cached_blocks`, which
/// gathers transactions until they have 100 outputs.
const CASES: [(&str, usize, Mix); 5] = [
    ("tx-2", 2, Mix::Strangers),
    ("tx-16", 16, Mix::Strangers),
    ("batch-100", 100, Mix::Strangers),
    ("batch-1024", 1024, Mix::Strangers),
    ("ours-2", 2, Mix::OursEvery(1)),
];

fn benchmarks() -> impl Iterator<Item = (&'static str, Fixture)> {
    CASES.into_iter().map(|(name, count, mix)| {
        let fixture = (7..)
            .map(|seed| build(seed, 3, 1, count, mix))
            .find(|fixture| {
                let pays = |key| fixture.recipients.contains(&Some(key));
                pays(0) == pays(1)
            })
            .unwrap();
        (name, fixture)
    })
}

fn bench(blood: &Blood) {
    println!(
        "{:<12} {:>12} {:>12}",
        "case", "Rust us/out", "Blood us/out"
    );
    for (name, fixture) in benchmarks() {
        let (found, wanted) = expected(&fixture);
        let mut results = vec![UNTOUCHED; fixture.results_len];
        assert_eq!(blood.scan(&fixture, &mut results), found, "{name}");
        assert_eq!(results, wanted, "{name}");

        let mut other = results.clone();
        // No byte of it is right, so that a scan which skips one shows. Writing and
        // comparing it is timed on both sides, and takes less than a thousandth of a scan.
        let wrong: Vec<u8> = wanted.iter().map(|byte| !byte).collect();
        let mut rust = |rounds| {
            time(rounds, &mut || {
                results.copy_from_slice(&wrong);
                assert_eq!(call(rust_scan, black_box(&fixture), &mut results), found);
                assert!(results == wanted, "{name}: Rust while timed");
            })
        };
        let mut port = |rounds| {
            time(rounds, &mut || {
                other.copy_from_slice(&wrong);
                assert_eq!(blood.scan(black_box(&fixture), &mut other), found);
                assert!(other == wanted, "{name}: Blood while timed");
            })
        };
        let rounds = ((0.05 / rust(1)) as usize).max(1);
        // In turn, and the ratio is taken for each turn, so that a slow spell on the machine hits both.
        let turns: Vec<_> = (0..25)
            .map(|_| {
                let first = rust(rounds);
                let blood = port(2 * rounds);
                ((first + rust(rounds)) / 2.0, blood)
            })
            .collect();

        let count = fixture.outputs.len() / OUTPUT_LEN;
        let microseconds = |seconds| seconds * 1e6 / count as f64;
        println!(
            "{name:<12} {:>12.2} {:>12.2} {:>22}",
            microseconds(median(turns.iter().map(|turn| turn.0))),
            microseconds(median(turns.iter().map(|turn| turn.1))),
            median(turns.iter().map(|turn| turn.1 / turn.0)),
        );
    }
}

fn median(values: impl Iterator<Item = f64>) -> f64 {
    let mut values: Vec<_> = values.collect();
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

fn time(rounds: usize, run: &mut dyn FnMut()) -> f64 {
    let start = Instant::now();
    for _ in 0..rounds {
        run();
    }
    start.elapsed().as_secs_f64() / rounds as f64
}

/// Layout: pool, key bytes, output bytes, number found (u32 each), keys, outputs, expected results.
fn dump(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    let benchmarks = benchmarks().map(|(name, fixture)| (format!("bench {name}"), fixture));
    for (name, fixture) in fixtures(0).into_iter().chain(malformed()).chain(benchmarks) {
        let (found, results) = expected(&fixture);
        let Fixture {
            pool,
            keys,
            outputs,
            ..
        } = fixture;
        let mut file = Vec::new();
        for n in [pool, keys.len() as u32, outputs.len() as u32, found] {
            file.extend_from_slice(&n.to_le_bytes());
        }
        file.extend([keys, outputs, results].concat());
        fs::write(dir.join(name), file).unwrap();
    }
}
