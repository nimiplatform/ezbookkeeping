package datastore

import (
	"database/sql"

	"modernc.org/sqlite"
)

func init() {
	// Register pure-Go modernc.org/sqlite under the "sqlite3" driver name expected by xorm
	// so ezBookkeeping builds as a self-contained CGO_ENABLED=0 binary on every desktop OS.
	sql.Register("sqlite3", &sqlite.Driver{})
}
