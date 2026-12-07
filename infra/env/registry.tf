# The registries of the two images. env.sh pushes each image with its git commit as the tag.
#   peekaboo-api:    server/Dockerfile, for the API, migrate, scheduler, plain-check worker and Alert sender
#   peekaboo-worker: server/Dockerfile.worker, with Chromium, for the first-check and browser-check workers

resource "aws_ecr_repository" "api" {
  name                 = "peekaboo-api"
  image_tag_mutability = "MUTABLE"
  # So that `down` removes it with its images.
  force_delete = true
}

# env.sh finds it next to peekaboo-api in the same registry, by this name.
resource "aws_ecr_repository" "worker" {
  name                 = "peekaboo-worker"
  image_tag_mutability = "MUTABLE"
  force_delete         = true
}
