terraform {
  required_version = ">= 1.16.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
  }

  backend "s3" {
    bucket       = "cloude-tech-lab1-tfstate-018724217872"
    key          = "lab3/terraform.tfstate"
    region       = "eu-central-1"
    use_lockfile = true
  }
}
