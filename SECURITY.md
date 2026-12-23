# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| v2.x    | :white_check_mark: |
| v1.x    | :x:                |

## Security Design Overview

This project implements the following baseline protections:
- Fail-fast environment validation (`ADMIN_PASSWORD`, `SESSION_SECRET`) with no hardcoded fallback secrets.
- `PBKDF2-SHA256` (100,000 iterations + random salt) password storage and server-side revocable `HttpOnly; SameSite=Strict` sessions.
- Origin/CSRF enforcement on state-changing APIs, strict `Content-Security-Policy` and `HSTS` headers, and `CF-Connecting-IP`-based rate limiting & brute-force lockout.
- Role isolation between public customer endpoints (`/api/public/*`) and authenticated admin endpoints (`/api/admin/*`), plus disposable invite codes for LINE staff binding.

## Reporting a Vulnerability

If you discover a security vulnerability in this repository:
1. **Do not** open a public GitHub issue with exploit details or proof-of-concept payloads.
2. Please contact the repository maintainer privately via GitHub Security Advisories (Private Vulnerability Reporting) with:
   - Affected endpoint or file path
   - Reproduction steps and potential impact
   - Suggested remediation (if any)

We aim to acknowledge reports within 72 hours and provide a fix or mitigation plan promptly.
