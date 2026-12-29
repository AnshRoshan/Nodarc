package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func server(t *testing.T, curves []tls.CurveID, minVersion uint16, ready bool) (string, *x509.CertPool) {
	t.Helper()
	if !ready {
		return responseServer(t, curves, minVersion, http.StatusServiceUnavailable, "not ready\n")
	}
	return responseServer(t, curves, minVersion, http.StatusOK, "ready\n")
}

func responseServer(t *testing.T, curves []tls.CurveID, minVersion uint16, status int, body string) (string, *x509.CertPool) {
	t.Helper()
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/ready" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
	s.TLS = &tls.Config{MinVersion: minVersion, CurvePreferences: curves}
	s.StartTLS()
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	return strings.TrimPrefix(s.URL, "https://"), roots
}

func TestObservedHybridAndClassicalFallback(t *testing.T) {
	address, roots := server(t, []tls.CurveID{tls.X25519MLKEM768, tls.X25519}, tls.VersionTLS12, true)
	var report bytes.Buffer
	if err := runChecks(address, "127.0.0.1", roots, &report); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"hybrid-only offer", "hybrid and classical offer", "classical-only offer", "Observed legacy TLS 1.2"} {
		if !strings.Contains(report.String(), want) {
			t.Fatalf("missing observation %q", want)
		}
	}
}

func TestClassicalOnlyNeverReportedAsHybrid(t *testing.T) {
	address, roots := server(t, []tls.CurveID{tls.X25519}, tls.VersionTLS13, true)
	var report bytes.Buffer
	if err := runChecks(address, "127.0.0.1", roots, &report); err == nil || strings.Contains(report.String(), "Observed TLS 1.3 X25519MLKEM768") {
		t.Fatal("classical-only server must not pass the hybrid check")
	}
}

func TestTrustAndHTTPSReadinessRequired(t *testing.T) {
	curves := []tls.CurveID{tls.X25519MLKEM768}
	address, roots := server(t, curves, tls.VersionTLS13, true)
	if _, err := probe(address, "untrusted.invalid", roots, tls.VersionTLS13, curves); err == nil {
		t.Fatal("wrong certificate name accepted")
	}
	if _, err := probe(address, "127.0.0.1", x509.NewCertPool(), tls.VersionTLS13, curves); err == nil {
		t.Fatal("untrusted certificate accepted")
	}
	unready, roots := server(t, curves, tls.VersionTLS13, false)
	if _, err := probe(unready, "127.0.0.1", roots, tls.VersionTLS13, curves); err == nil {
		t.Fatal("unready HTTPS endpoint accepted")
	}
}

func TestExactBackendReadinessResponse(t *testing.T) {
	curves := []tls.CurveID{tls.X25519MLKEM768}
	for _, tc := range []struct {
		name   string
		status int
		body   string
		ready  bool
	}{
		{"exact response", http.StatusOK, "ready\n", true},
		{"missing LF", http.StatusOK, "ready", false},
		{"extra LF", http.StatusOK, "ready\n\n", false},
		{"extra bytes", http.StatusOK, "ready\ntrailing", false},
		{"wrong body", http.StatusOK, "not ready\n", false},
		{"wrong status", http.StatusServiceUnavailable, "ready\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			address, roots := responseServer(t, curves, tls.VersionTLS13, tc.status, tc.body)
			if _, err := probe(address, "127.0.0.1", roots, tls.VersionTLS13, curves); (err == nil) != tc.ready {
				t.Fatalf("readiness result does not match exact HTTP status and body contract: %v", err)
			}
		})
	}
}
