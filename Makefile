FORGE_STD_TAG := v1.16.2

.PHONY: setup test clean

## Everything needed to start coding. Only .env still needs filling in.
setup: node_modules contracts/lib/forge-std .env
	@echo "ready. fill in BEBOP_SOURCE_AUTH in .env"

node_modules:
	bun install

# Plain shallow clone, not a submodule: nothing to init on fresh clones, and the
# pinned tag keeps it reproducible. .git is stripped so it isn't a nested repo.
contracts/lib/forge-std:
	git -c advice.detachedHead=false clone --quiet --depth 1 --branch $(FORGE_STD_TAG) \
		https://github.com/foundry-rs/forge-std $@
	rm -rf $@/.git

.env:
	cp .env.example .env

test:
	bun test
	cd contracts && forge test

clean:
	rm -rf node_modules contracts/lib contracts/out contracts/cache src/abis.generated.ts
