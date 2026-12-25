add_rules("mode.debug", "mode.release")

-- Freeze the SDK recipe from the 1.0.1 release. Current recipes export newer
-- EnTT layout defines (SPARSE_PAGE=4096 instead of this SDK's 2048).
add_repositories("liteldev-repo https://github.com/LiteLDev/xmake-repo.git 06d811f2e624150c9dd27f4adfbe8305889088a6")

add_requires("levilamina 1.0.1", {configs = {target_type = "server"}})
add_requires("levibuildscript 0.3.0")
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

    -- Keep the package location identical to tooth.json and the real loader.
    -- This copies only our mod, never the proprietary BDS distribution.
    after_build(function (target)
        local package_dir = path.join(os.projectdir(), "bin", "PanelLL")
        os.mkdir(package_dir)
        os.cp(target:targetfile(), package_dir)
        local symbols = target:symbolfile()
        if symbols and os.isfile(symbols) then
            os.cp(symbols, package_dir)
        end
        os.cp(path.join(os.projectdir(), "manifest.json"), package_dir)
    end)
