The core integration suite uses the following Cargo dev dependency:

```toml
[dev-dependencies]
proptest = { version = "=1.9.0", default-features = false, features = ["std"] }
```

The test branch contains the written contract and integration tests. Add this
entry to the core manifest when integrating the suite with the implementation.
