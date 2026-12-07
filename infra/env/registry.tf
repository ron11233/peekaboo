# The registry of the API image. env.sh pushes each image with its git commit as the tag.

resource "aws_ecr_repository" "api" {
  name                 = "peekaboo-api"
  image_tag_mutability = "MUTABLE"
  # So that `down` removes it with its images.
  force_delete = true
}
