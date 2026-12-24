# Builds in Ubuntu with clang 18. Output stays outside the Windows folder, which is slow from WSL.
#   make            PC build            make unit       C++ tests, with run-time checks
#   make ps5check   compile the portable core with the PS5 SDK (nothing is sent anywhere)
BUILD ?= $(HOME)/ps5-build/music-bridge
CXX := clang++-18
CXXFLAGS := -std=c++20 -Wall -Wextra -Wshadow -Wconversion -Werror
# Undefined behaviour and out-of-range container access stop the program. AddressSanitizer would
# also need the package libclang-rt-18-dev: make CHECKED="-O1 -g -fsanitize=address,undefined"
CHECKED := -O1 -g -fsanitize=undefined -fsanitize-trap=undefined -D_GLIBCXX_ASSERTIONS
ADDONS := subsonic gta6
# With Rust in them (addons/rust/build.sh)
RUST := spotify ytmusic radio cast
# The online part of the store: built the same way, but no addon
HELPER := online
CORE := core/json.cpp core/app.cpp core/packages.cpp core/server.cpp core/sound.cpp
HDRS := $(wildcard core/*.hpp) core/version.h

all: $(BUILD)/ps5mb-core $(BUILD)/ps5mb-demo $(BUILD)/ps5mb-lounge $(patsubst %,$(BUILD)/addon-%,$(ADDONS) $(RUST) $(HELPER))
unit: $(BUILD)/unit $(BUILD)/voice-test
	$(BUILD)/unit
	$(BUILD)/voice-test
ps5check: $(BUILD)/ps5mb-core.elf $(BUILD)/ps5mb-demo.elf $(patsubst %,$(BUILD)/addon-%.elf,$(ADDONS) $(RUST) $(HELPER))

$(BUILD)/ps5mb-core: $(CORE) core/main.cpp web/index.html addons/common/wav.hpp $(HDRS) Makefile | $(BUILD)
	$(CXX) $(CXXFLAGS) $(CHECKED) $(CORE) core/main.cpp -lpthread -o $@
$(BUILD)/ps5mb-demo: core/json.cpp addons/demo/demo.cpp addons/common/addon.hpp $(HDRS) Makefile | $(BUILD)
	$(CXX) $(CXXFLAGS) $(CHECKED) core/json.cpp addons/demo/demo.cpp -o $@
# For the tests: the same program with its id built in, like an addon of the store.
$(BUILD)/ps5mb-%: core/json.cpp addons/demo/demo.cpp addons/common/addon.hpp $(HDRS) Makefile | $(BUILD)
	$(CXX) $(CXXFLAGS) $(CHECKED) -DADDON_ID='"$*"' core/json.cpp addons/demo/demo.cpp -o $@
$(patsubst %,$(BUILD)/addon-%,$(filter-out gta6,$(ADDONS))): $(BUILD)/addon-%: $(wildcard addons/*/*.cpp) core/json.cpp $(wildcard addons/common/*.hpp) $(HDRS) Makefile | $(BUILD)
	$(CXX) $(CXXFLAGS) $(CHECKED) core/json.cpp addons/$*/$*.cpp -o $@
$(BUILD)/flac-test: tests/flac.cpp core/json.cpp $(wildcard addons/common/*.hpp) | $(BUILD)
	$(CXX) $(CXXFLAGS) $(CHECKED) core/json.cpp tests/flac.cpp -lpthread -o $@
$(BUILD)/voice-test: tests/voice.c $(wildcard console/inject/*.[ch]) | $(BUILD)
	clang-18 -g -O1 -Wall -Wextra tests/voice.c -o $@ -lpthread

$(BUILD)/unit: $(CORE) core/tests/unit.cpp $(HDRS) Makefile | $(BUILD)
	$(CXX) $(CXXFLAGS) $(CHECKED) $(CORE) core/tests/unit.cpp -lpthread -o $@
$(BUILD)/ps5mb-core.elf: $(CORE) core/main.cpp web/index.html addons/common/wav.hpp $(wildcard console/*.?pp) console/inject/voice.h $(HDRS) Makefile | $(BUILD)
	@test -n "$(PS5_PAYLOAD_SDK)" || { echo "PS5_PAYLOAD_SDK is not set (use a login shell)"; exit 1; }
	$(PS5_PAYLOAD_SDK)/bin/prospero-clang++ $(CXXFLAGS) -O2 $(CORE) core/main.cpp console/native_sink.cpp -lkernel_sys -o $@
$(BUILD)/ps5mb-demo.elf: core/json.cpp addons/demo/demo.cpp addons/common/addon.hpp $(HDRS) Makefile | $(BUILD)
	@test -n "$(PS5_PAYLOAD_SDK)" || { echo "PS5_PAYLOAD_SDK is not set (use a login shell)"; exit 1; }
	$(PS5_PAYLOAD_SDK)/bin/prospero-clang++ $(CXXFLAGS) -O2 core/json.cpp addons/demo/demo.cpp -o $@
$(patsubst %,$(BUILD)/addon-%.elf,$(filter-out gta6,$(ADDONS))): $(BUILD)/addon-%.elf: $(wildcard addons/*/*.cpp) core/json.cpp $(wildcard addons/common/*.hpp) $(HDRS) Makefile | $(BUILD)
	$(PS5_PAYLOAD_SDK)/bin/prospero-clang++ $(CXXFLAGS) -O2 -s core/json.cpp addons/$*/$*.cpp -o $@
# With parts of Radio 305, which keep their own style. On the PC the game is only pretended.
GTA := addons/gta6/radio305
GTA_SRC := $(shell find addons/gta6 addons/rust -type f) core/third_party/dr_mp3.h core/json.cpp console/quint/icon0.png $(wildcard addons/common/*.hpp) $(HDRS)
$(BUILD)/addon-gta6: $(GTA_SRC) Makefile | $(BUILD)
	$(CXX) -std=c++20 -O1 -g -c $(GTA)/audio/pcm_pipeline.cpp -o $(BUILD)/gta6-pipeline.o
	$(CXX) -std=c++20 -O2 -c $(GTA)/art/cover_art.cpp -o $(BUILD)/gta6-cover.o
	MORE="$(CHECKED) -Wa,-I$(CURDIR) $(BUILD)/gta6-pipeline.o $(BUILD)/gta6-cover.o" bash addons/rust/build.sh pc gta6 $@
$(BUILD)/addon-gta6.elf: $(GTA_SRC) Makefile | $(BUILD)
	mkdir -p $(BUILD)/gta6 && rm -f $(BUILD)/gta6/*.o
	printf '%s\n' $(GTA)/*/*.cpp | xargs -P 4 -I{} sh -c '$(PS5_PAYLOAD_SDK)/bin/prospero-clang++ -std=c++20 -O2 -Wall -Wextra -DSR_PS5 -c {} -o $(BUILD)/gta6/$$(basename {} .cpp).o'
	MORE="-DSR_PS5 -Wa,-I$(CURDIR) $$(echo $(BUILD)/gta6/*.o)" bash addons/rust/build.sh ps5 gta6 $@
RUST_SRC := $(shell find addons/rust $(addprefix addons/,$(RUST) $(HELPER)) -type f) core/json.cpp $(wildcard addons/common/*.hpp) $(HDRS)
$(patsubst %,$(BUILD)/addon-%,$(RUST) $(HELPER)): $(BUILD)/addon-%: $(RUST_SRC) | $(BUILD)
	bash addons/rust/build.sh pc $* $@
$(patsubst %,$(BUILD)/addon-%.elf,$(RUST) $(HELPER)): $(BUILD)/addon-%.elf: $(RUST_SRC) | $(BUILD)
	bash addons/rust/build.sh ps5 $* $@
# Needs the video libraries (addons/pip/build.sh), so it is not in "store".
PIP_SRC := $(shell find addons/pip -type f) core/json.cpp addons/common/addon.hpp $(wildcard console/inject/*.h) $(HDRS)
$(BUILD)/addon-pip: $(PIP_SRC) | $(BUILD)
	bash addons/pip/build.sh pc $@
$(BUILD)/addon-pip.elf: $(PIP_SRC) | $(BUILD)
	bash addons/pip/build.sh ps5 $@
addon-pip: $(BUILD)/addon-pip
pip: $(BUILD)/addon-pip.elf tools/addons.json addons/icons/pip.png
	mkdir -p $(BUILD)/store/pip && cp addons/icons/pip.png $(BUILD)/store/pip/icon.png && ln -f $(BUILD)/addon-pip.elf $(BUILD)/store/pip/addon.elf
	python3 -I -c 'import json,sys; json.dump(dict(json.load(open("tools/addons.json"))["pip"], id="pip", author="Quint"), open(sys.argv[1], "w"))' $(BUILD)/store/pip/addon.json
# The addons for tools/qnt.mjs, which makes .qnt files of them. They are not in quint.elf.
store: $(patsubst %,$(BUILD)/addon-%.elf,$(ADDONS) $(RUST)) tools/addons.json $(wildcard addons/icons/*.png)
	for i in $(ADDONS) $(RUST); do mkdir -p $(BUILD)/store/$$i && cp addons/icons/$$i.png $(BUILD)/store/$$i/icon.png && ln -f $(BUILD)/addon-$$i.elf $(BUILD)/store/$$i/addon.elf && python3 -I -c 'import json,sys; json.dump(dict(json.load(open("tools/addons.json"))[sys.argv[1]], id=sys.argv[1], author="Quint"), open(sys.argv[2], "w"))' $$i $(BUILD)/store/$$i/addon.json || exit 1; done
# The one file to run on the console (console/quint/main.c): core, menus and store.
quint: $(BUILD)/quint.elf
$(BUILD)/inject.elf: $(wildcard console/inject/*) | $(BUILD)
	bash console/inject/build.sh $@
$(BUILD)/quint.elf: $(wildcard console/quint/*) core/version.h $(BUILD)/inject.elf $(BUILD)/ps5mb-core.elf $(BUILD)/addon-online.elf Makefile
	$(PS5_PAYLOAD_SDK)/bin/prospero-clang -O2 -s -Wall -Wextra -Wa,-I$(BUILD) console/quint/main.c -lSceNet -lSceNetCtl -lSceIpmi -lSceAppInstUtil -lSceSystemService -lSceUserService -lkernel_sys -o $@
$(BUILD):
	mkdir -p $@
clean:
	rm -f $(BUILD)/voice-test $(BUILD)/ps5mb-core $(BUILD)/unit $(BUILD)/ps5mb-core.elf $(BUILD)/ps5mb-demo $(BUILD)/ps5mb-demo.elf
.PHONY: store pip addon-pip quint all unit ps5check clean
