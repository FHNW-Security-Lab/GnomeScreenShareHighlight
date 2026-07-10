#!/usr/bin/env bash

set -euo pipefail

readonly PACKAGE_NAME='gnome-shell-extension-share-window-highlight'
readonly EXTENSION_UUID='share-window-highlight@blacksheeep'
readonly DEBIAN_REVISION="${DEBIAN_REVISION:-1}"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly OUTPUT_DIR="${OUTPUT_DIR:-${SCRIPT_DIR}/dist}"
readonly CONTROL_TEMPLATE="${SCRIPT_DIR}/packaging/debian/control.in"

printf '=== Building Debian Package for %s ===\n\n' "${PACKAGE_NAME}"
printf 'Checking build dependencies...\n'

readonly -a BUILD_PACKAGES=(
    'dpkg'
    'libglib2.0-bin'
)
readonly -a BUILD_COMMANDS=(
    'dpkg-deb'
    'glib-compile-schemas'
)

missing_packages=()
for index in "${!BUILD_PACKAGES[@]}"; do
    if ! command -v "${BUILD_COMMANDS[index]}" >/dev/null 2>&1; then
        missing_packages+=("${BUILD_PACKAGES[index]}")
        printf '  Missing: %s\n' "${BUILD_PACKAGES[index]}"
    fi
done

if ((${#missing_packages[@]} > 0)); then
    printf '\nInstall missing dependencies with:\n'
    printf '  sudo apt install'
    printf ' %s' "${missing_packages[@]}"
    printf '\n'
    exit 1
fi

printf '  All build dependencies are installed.\n\n'

upstream_version="$({
    sed -nE \
        's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"?([^",[:space:]]+)"?[[:space:]]*,?[[:space:]]*$/\1/p' \
        "${SCRIPT_DIR}/metadata.json"
} | head -n 1)"

if [[ -z "${upstream_version}" ]]; then
    printf 'Error: could not read the extension version from metadata.json.\n' >&2
    exit 1
fi

readonly PACKAGE_VERSION="${upstream_version}-${DEBIAN_REVISION}"
if ! dpkg --validate-version "${PACKAGE_VERSION}" >/dev/null 2>&1; then
    printf 'Error: %s is not a valid Debian package version.\n' "${PACKAGE_VERSION}" >&2
    exit 1
fi

if [[ ! -f "${CONTROL_TEMPLATE}" ]]; then
    printf 'Error: Debian control template not found: %s\n' "${CONTROL_TEMPLATE}" >&2
    exit 1
fi

build_dir="$(mktemp -d "${TMPDIR:-/tmp}/${PACKAGE_NAME}.XXXXXX")"
cleanup() {
    rm -rf -- "${build_dir}"
}
trap cleanup EXIT

readonly PACKAGE_ROOT="${build_dir}/${PACKAGE_NAME}_${PACKAGE_VERSION}_all"
readonly EXTENSION_DIR="${PACKAGE_ROOT}/usr/share/gnome-shell/extensions/${EXTENSION_UUID}"
readonly SCHEMAS_DIR="${EXTENSION_DIR}/schemas"
readonly DOC_DIR="${PACKAGE_ROOT}/usr/share/doc/${PACKAGE_NAME}"
readonly PACKAGE_FILE="${OUTPUT_DIR}/${PACKAGE_NAME}_${PACKAGE_VERSION}_all.deb"

printf 'Staging extension files...\n'
install -d -m 0755 \
    "${PACKAGE_ROOT}/DEBIAN" \
    "${SCHEMAS_DIR}" \
    "${DOC_DIR}"

install -m 0644 \
    "${SCRIPT_DIR}/extension.js" \
    "${SCRIPT_DIR}/metadata.json" \
    "${SCRIPT_DIR}/prefs.js" \
    "${SCRIPT_DIR}/stylesheet.css" \
    "${EXTENSION_DIR}/"
install -m 0644 \
    "${SCRIPT_DIR}/schemas/org.gnome.shell.extensions.share-window-highlight.gschema.xml" \
    "${SCHEMAS_DIR}/"
install -m 0644 "${SCRIPT_DIR}/README.md" "${DOC_DIR}/README.md"
install -m 0644 "${SCRIPT_DIR}/LICENSE" "${DOC_DIR}/copyright"

printf 'Compiling GSettings schemas...\n'
glib-compile-schemas --strict "${SCHEMAS_DIR}"

printf 'Generating package metadata...\n'
read -r installed_size _ < <(du -sk "${PACKAGE_ROOT}/usr")
sed \
    -e "s/@VERSION@/${PACKAGE_VERSION}/g" \
    -e "s/@INSTALLED_SIZE@/${installed_size}/g" \
    "${CONTROL_TEMPLATE}" >"${PACKAGE_ROOT}/DEBIAN/control"
chmod 0644 "${PACKAGE_ROOT}/DEBIAN/control"

(
    cd "${PACKAGE_ROOT}"
    find usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum
) >"${PACKAGE_ROOT}/DEBIAN/md5sums"
chmod 0644 "${PACKAGE_ROOT}/DEBIAN/md5sums"

printf 'Building package...\n'
mkdir -p -- "${OUTPUT_DIR}"
rm -f -- "${PACKAGE_FILE}"
dpkg-deb --root-owner-group --build "${PACKAGE_ROOT}" "${PACKAGE_FILE}"

if [[ "${OUTPUT_DIR}" == "${SCRIPT_DIR}/dist" && "${PWD}" == "${SCRIPT_DIR}" ]]; then
    install_path="./dist/$(basename -- "${PACKAGE_FILE}")"
else
    install_path="${PACKAGE_FILE}"
fi

printf '\nPackage built successfully:\n  %s\n\n' "${PACKAGE_FILE}"
printf 'Install it with:\n  sudo apt install %s\n' "${install_path}"
