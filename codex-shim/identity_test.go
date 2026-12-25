package main

import (
	"regexp"
	"testing"
)

func TestDeriveUUIDDeterministicAndValidFormat(t *testing.T) {
	salt := "0123456789abcdef0123456789abcdef"
	a1 := DeriveUUID(salt, "pk:abc")
	a2 := DeriveUUID(salt, "pk:abc")
	b := DeriveUUID(salt, "pk:abd")
	if a1 != a2 {
		t.Errorf("not deterministic: %s vs %s", a1, a2)
	}
	if a1 == b {
		t.Errorf("different seeds gave same UUID: %s", a1)
	}
	re := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	if !re.MatchString(a1) {
		t.Errorf("UUID format invalid (version/variant): %s", a1)
	}
	// different salt must change UUID
	if DeriveUUID("fedcba9876543210fedcba9876543210", "pk:abc") == a1 {
		t.Error("salt has no effect")
	}
}

func TestNewRandomUUIDFormat(t *testing.T) {
	re := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	u1, u2 := NewRandomUUID(), NewRandomUUID()
	if !re.MatchString(u1) || !re.MatchString(u2) {
		t.Errorf("random UUID format invalid: %s, %s", u1, u2)
	}
	if u1 == u2 {
		t.Errorf("two random UUIDs identical: %s", u1)
	}
}
