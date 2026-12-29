// This diagnostic uses standard TLS, not an implementation of a KEM.
package main

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"time"
)

const fixtureAddress = "127.0.0.1:8443"

func probe(address, name string, roots *x509.CertPool, version uint16, curves []tls.CurveID) (tls.CurveID, error) {
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 5 * time.Second}, "tcp", address, &tls.Config{
		RootCAs: roots, ServerName: name, MinVersion: version, MaxVersion: version,
		CurvePreferences: curves, SessionTicketsDisabled: true,
		NextProtos: []string{"http/1.1"},
	})
	if err != nil {
		return 0, fmt.Errorf("verified TLS handshake failed: %w", err)
	}
	defer conn.Close()
	state := conn.ConnectionState()
	if state.Version != version || !state.HandshakeComplete || state.DidResume || len(state.VerifiedChains) == 0 {
		return 0, fmt.Errorf("unexpected TLS version, resumption or verification state")
	}
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return 0, err
	}
	req, err := http.NewRequest(http.MethodGet, "https://"+name+"/api/ready", nil)
	if err != nil {
		return 0, err
	}
	req.Close = true
	if err = req.Write(conn); err != nil {
		return 0, err
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64))
	// The backend GET /api/ready returns exactly six bytes, including the LF.
	if err != nil || resp.StatusCode != http.StatusOK || string(body) != "ready\n" {
		return 0, fmt.Errorf("HTTPS app readiness did not return HTTP 200 ready")
	}
	return state.CurveID, nil
}

func requireGroup(address, name string, roots *x509.CertPool, label string, offered []tls.CurveID, expected tls.CurveID) error {
	group, err := probe(address, name, roots, tls.VersionTLS13, offered)
	if err != nil {
		return fmt.Errorf("%s: %w", label, err)
	}
	if group != expected {
		return fmt.Errorf("%s: negotiated group %s, expected %s", label, group, expected)
	}
	return nil
}

func runChecks(address, name string, roots *x509.CertPool, report io.Writer) error {
	hybrid, classical := tls.X25519MLKEM768, tls.X25519
	if err := requireGroup(address, name, roots, "hybrid-only TLS 1.3", []tls.CurveID{hybrid}, hybrid); err != nil {
		return err
	}
	fmt.Fprintln(report, "Observed TLS 1.3 X25519MLKEM768 (hybrid-only offer), verified certificate and HTTPS readiness.")
	if err := requireGroup(address, name, roots, "mixed TLS 1.3", []tls.CurveID{hybrid, classical}, hybrid); err != nil {
		return err
	}
	fmt.Fprintln(report, "Observed TLS 1.3 X25519MLKEM768 (hybrid and classical offer).")
	if err := requireGroup(address, name, roots, "legacy TLS 1.3", []tls.CurveID{classical}, classical); err != nil {
		return err
	}
	fmt.Fprintln(report, "Observed TLS 1.3 X25519 (classical-only offer); this connection was NOT hybrid.")
	// A failed legacy probe does not establish the server's rejection policy.
	group, err := probe(address, name, roots, tls.VersionTLS12, []tls.CurveID{classical})
	if err == nil {
		fmt.Fprintf(report, "Observed legacy TLS 1.2 (%s); this connection was NOT hybrid.\n", group)
	} else {
		fmt.Fprintln(report, "TLS 1.2 was not successfully observed; this does NOT establish a server rejection policy.")
	}
	return nil
}

func main() {
	if len(os.Args) != 2 || (os.Args[1] != "ready" && os.Args[1] != "check") {
		fmt.Fprintln(os.Stderr, "Use the isolated TLS fixture: probe ready|check")
		os.Exit(2)
	}
	pem, err := os.ReadFile("/fixture/ca.pem")
	roots := x509.NewCertPool()
	if err != nil || !roots.AppendCertsFromPEM(pem) {
		fmt.Fprintln(os.Stderr, "Missing synthetic fixture trust anchor.")
		os.Exit(1)
	}
	if os.Args[1] == "ready" {
		_, err = probe(fixtureAddress, "localhost", roots, tls.VersionTLS13, []tls.CurveID{tls.X25519MLKEM768, tls.X25519})
	} else {
		err = runChecks(fixtureAddress, "localhost", roots, os.Stdout)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
