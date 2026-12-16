FROM rocker/r-ver:4.5.2
RUN apt-get update && apt-get install -y --no-install-recommends libicu-dev libcurl4-openssl-dev libssl-dev libsodium-dev zlib1g-dev pkg-config && rm -rf /var/lib/apt/lists/*
RUN R -e "install.packages(c('plumber','jsonlite','crul','stringr'), repos='https://cloud.r-project.org'); stopifnot(all(vapply(c('plumber','jsonlite','crul','stringr'), requireNamespace, logical(1), quietly=TRUE)))"
WORKDIR /service
COPY plumber_revised.R run_revised.R ./
EXPOSE 8000
CMD ["Rscript", "run_revised.R"]
