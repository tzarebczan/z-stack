use std::{fs, hint::black_box, path::Path, time::Instant};

use scan_parity::{
    OUTPUT_LEN, RESULT_LEN,
    fixture::{Fixture, Mix, build},
    scan,
};

type Scan = unsafe extern "C" fn(u32, *const u8, usize, *const u8, usize, *mut u8, usize) -> u32;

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
        let Fixture {
            pool,
            keys,
            outputs,
        } = fixture;
        let found = unsafe {
            (self.scan)(
                *pool,
                keys.as_ptr(),
                keys.len(),
                outputs.as_ptr(),
                outputs.len(),
                results.as_mut_ptr(),
                results.len(),
            )
        };
        // A trap returns zero, which would otherwise read as "nothing found".
        if let Some(last_trap) = &self.last_trap {
            assert_eq!(unsafe { last_trap() }, 0, "the Blood library trapped");
        }
        found
    }
}

pub fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["check", library] => check(&Blood::open(library), 0..24),
        ["check", library, from, to] => check(
            &Blood::open(library),
            from.parse().unwrap()..to.parse().unwrap(),
        ),
        ["bench", library] => bench(&Blood::open(library)),
        ["dump", dir] => dump(Path::new(dir)),
        _ => {
            eprintln!("usage: parity check LIB [FROM TO] | bench LIB | dump DIR");
            std::process::exit(2);
        }
    }
}

fn check(blood: &Blood, seeds: std::ops::Range<u64>) {
    let (mut outputs, mut found) = (0, 0);
    for seed in seeds.clone() {
        // From batches below every threshold in either implementation to batches above them all.
        for (accounts, count) in [
            (1, 0),
            (1, 1),
            (1, 2),
            (2, 7),
            (1, 31),
            (1, 32),
            (1, 33),
            (3, 90),
            (1, 300),
        ] {
            for pool in [2, 3] {
                let fixture = build(
                    seed * 1000 + count as u64,
                    pool,
                    accounts,
                    count,
                    Mix::Hostile,
                );
                let mut expected = vec![0; count * RESULT_LEN];
                let mut actual = vec![0xaa; count * RESULT_LEN];
                let n = scan(pool, &fixture.keys, &fixture.outputs, &mut expected);
                let m = blood.scan(&fixture, &mut actual);
                for (i, (a, b)) in expected
                    .chunks(RESULT_LEN)
                    .zip(actual.chunks(RESULT_LEN))
                    .enumerate()
                {
                    assert_eq!(
                        a,
                        b,
                        "seed {seed} pool {pool} count {count} output {i} (kind {})",
                        i % 30
                    );
                }
                assert_eq!(n, m, "seed {seed} pool {pool} count {count}");
                outputs += count;
                found += n;
            }
        }
    }
    malformed(blood);
    println!(
        "identical: {outputs} outputs from seeds {seeds:?}, {found} of them payments to our keys"
    );
}

/// Both must refuse the same arguments.
fn malformed(blood: &Blood) {
    let good = build(1, 2, 1, 2, Mix::Strangers);
    let cases: [(&str, fn(&mut Fixture)); 8] = [
        ("unknown pool", |f| f.pool = 4),
        ("short key", |f| f.keys.truncate(127)),
        ("short output", |f| f.outputs.truncate(OUTPUT_LEN * 2 - 1)),
        ("key of zero", |f| f.keys[32..64].fill(0)),
        ("key not canonical", |f| f.keys[32..64].fill(0xff)),
        ("too many keys", |f| f.keys = f.keys[..64].repeat(256)),
        ("nullifier not canonical", |f| f.outputs[..32].fill(0xff)),
        ("commitment not canonical", |f| {
            f.outputs[OUTPUT_LEN + 32..OUTPUT_LEN + 64].fill(0xff)
        }),
    ];
    for (name, spoil) in cases {
        let mut fixture = Fixture {
            pool: good.pool,
            keys: good.keys.clone(),
            outputs: good.outputs.clone(),
        };
        spoil(&mut fixture);
        let mut results = [0; 2 * RESULT_LEN];
        assert_eq!(
            scan(fixture.pool, &fixture.keys, &fixture.outputs, &mut results),
            u32::MAX,
            "Rust: {name}"
        );
        assert_eq!(
            blood.scan(&fixture, &mut results),
            u32::MAX,
            "Blood: {name}"
        );
    }
}

/// The benchmark cases: name, pool, outputs, mix. All with one account, so two keys.
const CASES: [(&str, u32, usize, Mix); 4] = [
    ("block-4", 3, 4, Mix::Strangers),
    ("block-64", 3, 64, Mix::Strangers),
    ("block-1024", 3, 1024, Mix::Strangers),
    ("ours-16", 3, 16, Mix::OursEvery(1)),
];

fn bench(blood: &Blood) {
    println!(
        "{:<12} {:>12} {:>12} {:>8}",
        "case", "Rust us/out", "Blood us/out", "ratio"
    );
    for (name, pool, count, mix) in CASES {
        let fixture = build(7, pool, 1, count, mix);
        let mut results = vec![0; count * RESULT_LEN];
        let mut rust = || {
            scan(
                pool,
                black_box(&fixture.keys),
                black_box(&fixture.outputs),
                &mut results,
            )
        };
        let expected = rust();
        let once = time(1, &mut rust);
        let rounds = ((0.05 / once) as usize).max(1);
        let mut other = vec![0; count * RESULT_LEN];
        let mut port = || blood.scan(black_box(&fixture), &mut other);
        assert_eq!(port(), expected);
        // Interleaved, so that a slow spell on the machine hits both.
        let (mut a, mut b) = (Vec::new(), Vec::new());
        for _ in 0..15 {
            a.push(time(rounds, &mut rust));
            b.push(time(rounds, &mut port));
            b.push(time(rounds, &mut port));
            a.push(time(rounds, &mut rust));
        }
        let [a, b] = [a, b].map(|mut times| {
            times.sort_by(f64::total_cmp);
            times[times.len() / 2] * 1e6 / count as f64
        });
        // This build of Rust is only timed elsewhere, so its bytes are compared here.
        assert_eq!(results, other, "{name}: Blood differs from this build of Rust");
        // Four decimals, so that the gate does not judge a rounded ratio.
        println!("{name:<12} {a:>12.2} {b:>12.2} {:>8.4}", b / a);
    }
}

fn time(rounds: usize, run: &mut dyn FnMut() -> u32) -> f64 {
    let start = Instant::now();
    for _ in 0..rounds {
        black_box(run());
    }
    start.elapsed().as_secs_f64() / rounds as f64
}

/// Layout: pool, key bytes, output bytes (u32 each), keys, outputs, expected results.
fn dump(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    let hostile = [
        ("check-orchard", 2, 300, Mix::Hostile),
        ("check-ironwood", 3, 300, Mix::Hostile),
    ];
    for (name, pool, count, mix) in CASES.into_iter().chain(hostile) {
        let Fixture { keys, outputs, .. } = build(7, pool, 1, count, mix);
        let mut results = vec![0; count * RESULT_LEN];
        // What the scan returns is part of what a port has to get right.
        let found = scan(pool, &keys, &outputs, &mut results);
        let mut file = Vec::new();
        for n in [pool, keys.len() as u32, outputs.len() as u32, found] {
            file.extend_from_slice(&n.to_le_bytes());
        }
        file.extend([keys, outputs, results].concat());
        fs::write(dir.join(name), file).unwrap();
    }
}
