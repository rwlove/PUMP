package web

import (
	"errors"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestIsForeignKeyViolation(t *testing.T) {
	fk := &pgconn.PgError{Code: "23503"}
	if !isForeignKeyViolation(fmt.Errorf("delete: %w", fk)) {
		t.Error("wrapped 23503 not recognised")
	}
	if isForeignKeyViolation(&pgconn.PgError{Code: "23505"}) {
		t.Error("unique violation reported as FK violation")
	}
	if isForeignKeyViolation(errors.New("boom")) {
		t.Error("plain error reported as FK violation")
	}
}
