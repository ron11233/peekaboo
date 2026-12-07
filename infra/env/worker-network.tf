# The "worker" security group, for the three workers that open the pages of Watches: a second layer
# behind the address checks in the code. No inbound rule. Outbound only to the database and to
# addresses outside 10.0.0.0/8, which holds the VPC. Security groups cannot block the ECS task
# metadata endpoint (169.254.170.2) or the VPC's DNS: see docs/SPEC.md, Known limitations.

locals {
  # Every IPv4 address except 10.0.0.0/8.
  outside_10_0_0_0_8 = [
    "0.0.0.0/5", "8.0.0.0/7", "11.0.0.0/8", "12.0.0.0/6",
    "16.0.0.0/4", "32.0.0.0/3", "64.0.0.0/2", "128.0.0.0/1",
  ]
}

# Terraform removes the rule that lets everything out, which AWS adds to a new group.
resource "aws_security_group" "worker" {
  name        = "peekaboo-worker"
  description = "Peekaboo workers that open web pages"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "peekaboo-worker" }
}

resource "aws_vpc_security_group_egress_rule" "worker_out" {
  for_each = toset(local.outside_10_0_0_0_8)

  security_group_id = aws_security_group.worker.id
  description       = "Web pages and AWS services, outside the VPC"
  ip_protocol       = "-1"
  cidr_ipv4         = each.value
}

resource "aws_vpc_security_group_egress_rule" "worker_to_db" {
  security_group_id            = aws_security_group.worker.id
  description                  = "PostgreSQL"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.db.id
}
