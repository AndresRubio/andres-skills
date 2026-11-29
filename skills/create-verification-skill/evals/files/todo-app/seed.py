"""Create the schema and, on an empty database, the two seed todos."""
import store

if __name__ == "__main__":
    store.init(seed=True)
    print(f"seeded {store.db_path()}")
