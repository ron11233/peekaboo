# AUTH_TOKEN_SECRET, generated here. It is also kept in the (encrypted) Terraform state. The
# database password is in the secret that RDS manages (database.tf).

resource "random_password" "auth_token" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "auth_token" {
  name = "peekaboo-auth-token-secret"
  # Delete at once on `down`, so that the next `up` can use the name again.
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "auth_token" {
  secret_id     = aws_secretsmanager_secret.auth_token.id
  secret_string = random_password.auth_token.result
}
