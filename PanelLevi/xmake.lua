add_rules("mode.debug", "mode.release")

add_repositories("liteldev-repo https://github.com/LiteLDev/xmake-repo.git")

add_requires("levilamina 1.0.1", {configs = {target_type = "server"}})
add_requires("levibuildscript")
add_requires("lua 5.4")
add_requires("sol2")

if not has_config("vs_runtime") then
    set_runtimes("MD")
end

target("PanelLL")
    add_rules("@levibuildscript/linkrule")
    set_kind("shared")
    set_version("1.0.0")
    set_languages("cxx20")
    set_symbols("debug")
    set_exceptions("none")

    add_packages("levilamina", "levibuildscript", "lua", "sol2")

    add_defines(
        "LL_EXPORT",
        "UNICODE",
        "_UNICODE",
        "NOMINMAX"
    )

    add_cxflags(
        "/EHa",
        "/utf-8",
        "/W4",
        "/wd4100",
        "/wd4201",
        "/wd4251",
        "/wd4275",
        "/GR-"
    )

    add_includedirs("src")
    add_files("src/**.cpp")
    add_headerfiles("src/**.h")