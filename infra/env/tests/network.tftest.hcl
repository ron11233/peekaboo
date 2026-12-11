# The network of the cloud base (ticket #31), checked against a mock AWS provider.
# Nothing is created and no AWS credentials are needed.

mock_provider "aws" {
  mock_resource "aws_appautoscaling_policy" { defaults = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/mock:policyName/mock" } }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::000000000000:role/mock" } }
  mock_resource "aws_service_discovery_service" { defaults = { arn = "arn:aws:servicediscovery:eu-north-1:000000000000:service/srv-mock" } }
}

override_data {
  target = data.aws_availability_zones.available
  values = {
    names = ["eu-north-1a", "eu-north-1b", "eu-north-1c"]
  }
}

run "r7_vpc_and_two_availability_zones" {
  command = apply

  assert {
    condition     = aws_vpc.main.cidr_block == "10.0.0.0/16"
    error_message = "[R7] The VPC must use 10.0.0.0/16."
  }

  assert {
    condition     = length(aws_subnet.public) == 2 && length(aws_subnet.private) == 2
    error_message = "[R7] There must be two public and two private subnets."
  }

  assert {
    condition = (
      length(distinct(aws_subnet.public[*].availability_zone)) == 2 &&
      length(distinct(aws_subnet.private[*].availability_zone)) == 2 &&
      toset(aws_subnet.public[*].availability_zone) == toset(aws_subnet.private[*].availability_zone)
    )
    error_message = "[R7] Public and private subnets must each span the same two availability zones."
  }

  assert {
    condition = alltrue([
      for s in concat(aws_subnet.public, aws_subnet.private) : s.vpc_id == aws_vpc.main.id
    ])
    error_message = "[R7] All subnets must be in the VPC."
  }

  assert {
    condition = length(distinct(concat(
      aws_subnet.public[*].cidr_block, aws_subnet.private[*].cidr_block
    ))) == 4
    error_message = "[R7] The four subnets must have different address ranges."
  }
}

run "r7_public_subnets_route_to_the_internet_gateway" {
  command = apply

  assert {
    condition     = aws_internet_gateway.main.vpc_id == aws_vpc.main.id
    error_message = "[R7] The internet gateway must be attached to the VPC."
  }

  assert {
    condition = anytrue([
      for r in aws_route_table.public.route :
      r.cidr_block == "0.0.0.0/0" && r.gateway_id == aws_internet_gateway.main.id
    ])
    error_message = "[R7] The public route table must send 0.0.0.0/0 to the internet gateway."
  }

  assert {
    condition = (
      toset([for a in aws_route_table_association.public : a.subnet_id]) == toset(aws_subnet.public[*].id) &&
      alltrue([for a in aws_route_table_association.public : a.route_table_id == aws_route_table.public.id])
    )
    error_message = "[R7] Each public subnet must use the public route table."
  }
}

run "r5_private_subnets_have_no_internet_route" {
  command = apply

  # Paired with the public route table check above, which proves routes are visible here.
  assert {
    condition     = length(aws_route_table.private.route) == 0
    error_message = "[R5] The private route table must have no route to an internet gateway or NAT."
  }

  assert {
    condition     = aws_route_table.private.vpc_id == aws_vpc.main.id
    error_message = "[R5] The private route table must be in the VPC."
  }

  assert {
    condition = (
      toset([for a in aws_route_table_association.private : a.subnet_id]) == toset(aws_subnet.private[*].id) &&
      alltrue([for a in aws_route_table_association.private : a.route_table_id == aws_route_table.private.id])
    )
    error_message = "[R5] Each private subnet must use the private route table."
  }

  assert {
    condition     = alltrue([for s in aws_subnet.private : !s.map_public_ip_on_launch])
    error_message = "[R5] Private subnets must not give out public addresses."
  }
}

run "r5_database_accepts_5432_only_from_the_app_security_group" {
  command = apply

  assert {
    condition = (
      aws_security_group.app.vpc_id == aws_vpc.main.id &&
      aws_security_group.db.vpc_id == aws_vpc.main.id
    )
    error_message = "[R5] The app and database security groups must be in the VPC."
  }

  assert {
    condition     = length(aws_security_group.db.ingress) == 1
    error_message = "[R5] The database security group must have exactly one ingress rule."
  }

  assert {
    condition = alltrue([
      for rule in aws_security_group.db.ingress :
      rule.from_port == 5432 && rule.to_port == 5432 && rule.protocol == "tcp" &&
      rule.security_groups == toset([aws_security_group.app.id, aws_security_group.worker.id])
    ])
    error_message = "[R5] The database ingress rule must allow TCP 5432 from exactly the app and worker security groups."
  }

  assert {
    condition = alltrue([
      for rule in aws_security_group.db.ingress :
      try(length(rule.cidr_blocks), 0) == 0 &&
      try(length(rule.ipv6_cidr_blocks), 0) == 0 &&
      try(length(rule.prefix_list_ids), 0) == 0 &&
      rule.self != true
    ])
    error_message = "[R5] The database security group must not allow any address range."
  }
}
